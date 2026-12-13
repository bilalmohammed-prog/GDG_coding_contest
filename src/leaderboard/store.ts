// The leaderboard's Redis side (ARCHITECTURE.md §3.10): one sorted set per problem,
// `leaderboard:{problemId}`, member = userId, score = packed rank value (rank.ts).
//
// It is a derived view: everything here can be rebuilt from the `submissions` table
// (CLAUDE.md invariant #1). The consumer, rebuild.ts and verify all use the functions
// below, so "what the leaderboard should be" is defined once.
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { JudgedEvent } from '../shared/kafka.js';
import { INSTRUCTION_SLOT, rankValue, unpackRank } from './rank.js';
import { getLogger } from '../shared/logger.js';

const log = getLogger('leaderboard');

export const KEY_PREFIX = 'leaderboard:';
// Every function takes the prefix as its last argument (default KEY_PREFIX), so tests
// can work on their own keys next to the live board.
export const leaderboardKey = (problemId: string, prefix = KEY_PREFIX): string => `${prefix}${problemId}`;

type Entry = { userId: number; rank: number };

/**
 * The entry an event contributes, or null if it can't change the leaderboard. Mirrors
 * commit_result: zero scores are never stored in `submissions`, so they never rank.
 */
export function entryFor(e: JudgedEvent): Entry | null {
  if (e.score <= 0 || e.instructions === null) return null;
  if (e.instructions >= INSTRUCTION_SLOT) {
    // Can't be packed exactly. Never seen in practice (a 30 s sandbox runs far fewer
    // opcodes); verify would flag the mismatch.
    log.error(`${e.submissionId}: ${e.instructions} instructions exceed the packing range, skipped`);
    return null;
  }
  return { userId: e.userId, rank: rankValue(e.score, e.instructions) };
}

/**
 * Applies a batch of events with `ZADD … GT`: only ever raises a user's value, so
 * duplicates and out-of-order events give the same result. Returns the problems whose
 * sets were written. Throws if Redis fails (the caller then doesn't commit offsets).
 */
export async function applyEvents(redis: Redis, events: readonly JudgedEvent[], prefix = KEY_PREFIX): Promise<Set<string>> {
  const touched = new Set<string>();
  const pipe = redis.pipeline();
  for (const e of events) {
    const entry = entryFor(e);
    if (!entry) continue;
    pipe.zadd(leaderboardKey(e.problemId, prefix), 'GT', entry.rank, String(entry.userId));
    touched.add(e.problemId);
  }
  if (touched.size === 0) return touched;
  const results = await pipe.exec();
  for (const [err] of results ?? []) if (err) throw err;
  return touched;
}

/** problemId -> (userId -> rank value), as the `submissions` table says it should be. */
export type Expected = Map<string, Map<string, number>>;

export async function expectedFromDb(db: pg.Pool | pg.Client): Promise<Expected> {
  // numeric/bigint arrive as strings unless src/shared/db.ts's type parsers were loaded
  // in this process; convert here so callers with their own pool get the same result.
  const { rows } = await db.query<{
    user_id: number | string;
    problem_id: string;
    score: number | string;
    instruction_count: number | string | null;
  }>('SELECT user_id, problem_id, score, instruction_count FROM submissions WHERE score > 0');
  const expected: Expected = new Map();
  for (const r of rows) {
    if (r.instruction_count === null) continue;
    const instructions = Number(r.instruction_count);
    if (instructions >= INSTRUCTION_SLOT) continue;
    let set = expected.get(r.problem_id);
    if (!set) expected.set(r.problem_id, (set = new Map()));
    set.set(String(r.user_id), rankValue(Number(r.score), instructions));
  }
  return expected;
}

async function leaderboardKeys(redis: Redis, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', '500');
    cursor = next;
    // Only sorted sets: the pub/sub channel name shares the prefix but isn't a key, and
    // rebuild's temporary keys are skipped.
    keys.push(...batch.filter((k) => !k.includes(':rebuild:')));
  } while (cursor !== '0');
  return keys;
}

export async function readLive(redis: Redis, prefix = KEY_PREFIX): Promise<Expected> {
  const live: Expected = new Map();
  for (const key of await leaderboardKeys(redis, prefix)) {
    if ((await redis.type(key)) !== 'zset') continue;
    const flat = await redis.zrange(key, '0', '-1', 'WITHSCORES');
    const set = new Map<string, number>();
    for (let i = 0; i + 1 < flat.length; i += 2) set.set(flat[i]!, Number(flat[i + 1]));
    live.set(key.slice(prefix.length), set);
  }
  return live;
}

export type Mismatch = { problemId: string; userId: string; expected: number | null; actual: number | null };

/** Every (problem, user) where the live sets and the database disagree. */
export function diff(expected: Expected, live: Expected): Mismatch[] {
  const out: Mismatch[] = [];
  for (const problemId of new Set([...expected.keys(), ...live.keys()])) {
    const e = expected.get(problemId) ?? new Map<string, number>();
    const l = live.get(problemId) ?? new Map<string, number>();
    for (const userId of new Set([...e.keys(), ...l.keys()])) {
      const ev = e.get(userId) ?? null;
      const lv = l.get(userId) ?? null;
      if (ev !== lv) out.push({ problemId, userId, expected: ev, actual: lv });
    }
  }
  return out;
}

export function describeMismatch(m: Mismatch): string {
  const fmt = (v: number | null) => {
    if (v === null) return 'missing';
    const { score, instructions } = unpackRank(v);
    return `${score}/${instructions}`;
  };
  return `${m.problemId} user=${m.userId}: expected ${fmt(m.expected)}, leaderboard ${fmt(m.actual)}`;
}

/**
 * Rebuilds every leaderboard set from `submissions`, without losing events the
 * consumer applies meanwhile:
 *
 *   1. Read `submissions` (snapshot A), write each problem into a temporary key, and
 *      RENAME it over the live key (atomic: browsers never see an empty board). Sets
 *      for problems no longer in the table are deleted.
 *   2. Read `submissions` again (snapshot B) and `ZADD … GT` it into the live keys.
 *
 * Step 1 alone could lose an event the consumer applied to the old key between
 * snapshot A and the RENAME. Step 2 restores it: an event reaches the consumer only
 * after its transaction committed in Postgres, so anything applied before the RENAME
 * is in snapshot B. Everything after the RENAME lands on the new key.
 */
export async function rebuild(
  redis: Redis,
  db: pg.Pool | pg.Client,
  prefix = KEY_PREFIX,
  // Tests only: runs between snapshot A and the RENAME, where a concurrent consumer
  // write would be lost without step 2.
  afterSnapshot?: () => Promise<void>,
): Promise<{ problems: string[]; entries: number }> {
  const snapshotA = await expectedFromDb(db);
  await afterSnapshot?.();
  const stamp = `${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  for (const [problemId, set] of snapshotA) {
    const tmp = `${prefix}rebuild:${stamp}:${problemId}`;
    const pipe = redis.pipeline();
    pipe.del(tmp);
    const args: (string | number)[] = [];
    for (const [userId, rank] of set) args.push(rank, userId);
    for (let i = 0; i < args.length; i += 1000) pipe.zadd(tmp, ...args.slice(i, i + 1000));
    pipe.rename(tmp, leaderboardKey(problemId, prefix));
    const results = await pipe.exec();
    for (const [err] of results ?? []) if (err) throw err;
  }
  for (const key of await leaderboardKeys(redis, prefix)) {
    if (!snapshotA.has(key.slice(prefix.length))) await redis.del(key);
  }

  const snapshotB = await expectedFromDb(db);
  let entries = 0;
  for (const [problemId, set] of snapshotB) {
    const pipe = redis.pipeline();
    for (const [userId, rank] of set) pipe.zadd(leaderboardKey(problemId, prefix), 'GT', rank, userId);
    const results = await pipe.exec();
    for (const [err] of results ?? []) if (err) throw err;
    entries += set.size;
  }
  return { problems: [...snapshotB.keys()], entries };
}

/** Top N of a problem, best first, for browsers. */
export async function topN(redis: Redis, problemId: string, n: number, prefix = KEY_PREFIX): Promise<{ userId: string; score: number; instructions: number }[]> {
  const flat = await redis.zrevrange(leaderboardKey(problemId, prefix), 0, Math.max(0, n - 1), 'WITHSCORES');
  const out: { userId: string; score: number; instructions: number }[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ userId: flat[i]!, ...unpackRank(Number(flat[i + 1])) });
  return out;
}
