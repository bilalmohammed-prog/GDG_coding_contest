// The leaderboard's Redis side (src/leaderboard/store.ts), the analytics counter and
// the outbox cleanup, against a real Redis (REDIS_URL) and the test database
// (tests/helpers/testDb.ts: results committed here never reach Kafka).
//
// Isolation: sorted sets live under a per-run prefix, problems are per-run ids, and
// analytics keys are per-run, so the live board is never touched.
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '../../src/shared/db.js'; // numeric/bigint type parsers
import { countEvents, withCountScript } from '../../src/analytics/consumer.js';
import { rankValue } from '../../src/leaderboard/rank.js';
import { applyEvents, diff, expectedFromDb, leaderboardKey, readLive, rebuild, topN } from '../../src/leaderboard/store.js';
import type { Expected } from '../../src/leaderboard/store.js';
import { cleanupOutbox } from '../../src/reconciler/reconciler.js';
import { loadConfig } from '../../src/shared/config.js';
import type { JudgedEvent } from '../../src/shared/kafka.js';
import { createRedis } from '../../src/shared/redis.js';
import { testDatabaseUrl } from '../helpers/testDb.js';

const run = randomUUID().slice(0, 8);
const PREFIX = `test-lb-${run}:`;
const P1 = `p1-${run}`;
const P2 = `p2-${run}`;
const db = new pg.Pool({ connectionString: testDatabaseUrl() });
const redis = createRedis('command');
const users: number[] = [];
const newUser = () => {
  const id = randomInt(1_000_000, 2_000_000_000);
  users.push(id);
  return id;
};

beforeAll(async () => {
  await redis.ping();
});

afterAll(async () => {
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length) await redis.del(...keys);
  await db.query('DELETE FROM event_outbox WHERE aggregateid = ANY($1::text[])', [users.map(String)]);
  await db.query('DELETE FROM submissions WHERE user_id = ANY($1::bigint[])', [users]);
  await db.query('DELETE FROM submission_log WHERE user_id = ANY($1::bigint[])', [users]);
  await db.end();
  redis.disconnect();
});

/** A judged result written the only allowed way: submission_log row + commit_result. */
async function commit(userId: number, problemId: string, score: number, instructions: number): Promise<JudgedEvent> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO submission_log (user_id, problem_id, idempotency_key, code, language)
     VALUES ($1, $2, $3, 'pass', 'python') RETURNING id`,
    [userId, problemId, randomUUID()],
  );
  const id = rows[0]!.id;
  const verdict = score > 0 ? 'ACCEPTED' : 'WRONG_ANSWER';
  await db.query('SELECT commit_result($1, $2, $3, $4, $5)', [id, verdict, score, instructions, '']);
  return { submissionId: id, userId, problemId, verdict, score, instructions, judgedAt: new Date().toISOString() };
}

/** Only this run's problems, so parallel tests writing the test DB don't interfere. */
function only(e: Expected, problems: string[]): Expected {
  return new Map([...e].filter(([p]) => problems.includes(p)));
}

function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

describe('applyEvents', () => {
  it('duplicate and out-of-order events give the same board as the submissions table', async () => {
    const [a, b, c] = [newUser(), newUser(), newUser()];
    const events = [
      await commit(a, P1, 10, 5000),
      await commit(a, P1, 12, 9000), // better score, more instructions: wins
      await commit(a, P1, 12, 8000), // same score, fewer instructions: wins
      await commit(b, P1, 12, 8000), // ties with a
      await commit(b, P1, 0, 100),   // zero score: never ranks
      await commit(c, P1, 3.3, 1),
      await commit(c, P2, 1.5, 42),
    ];
    // Every event twice, shuffled: what Kafka Connect replays after a crash look like.
    await applyEvents(redis, shuffle([...events, ...events]), PREFIX);

    const live = only(await readLive(redis, PREFIX), [P1, P2]);
    const expected = only(await expectedFromDb(db), [P1, P2]);
    expect(diff(expected, live)).toEqual([]);
    expect(live.get(P1)?.get(String(a))).toBe(rankValue(12, 8000));

    const top = await topN(redis, P1, 10, PREFIX);
    expect(top.map((t) => t.userId)).toEqual(expect.arrayContaining([String(a), String(b), String(c)]));
    expect(top.at(-1)).toEqual({ userId: String(c), score: 3.3, instructions: 1 });
  });

  it('a worse late event never lowers a value (ZADD GT)', async () => {
    const u = newUser();
    const best = await commit(u, P1, 9, 100);
    const worse = await commit(u, P1, 9, 200);
    await applyEvents(redis, [best], PREFIX);
    await applyEvents(redis, [worse], PREFIX);
    expect(Number(await redis.zscore(leaderboardKey(P1, PREFIX), String(u)))).toBe(rankValue(9, 100));
  });
});

describe('rebuild', () => {
  it('matches the submissions table and removes entries with nothing behind them', async () => {
    const u = newUser();
    await commit(u, P2, 4, 400);
    // Wrong entries on the board: a phantom user and a problem the DB doesn't have.
    await redis.zadd(leaderboardKey(P2, PREFIX), rankValue(99, 1), '1');
    await redis.zadd(leaderboardKey(`gone-${run}`, PREFIX), rankValue(1, 1), '2');

    await rebuild(redis, db, PREFIX);

    const live = await readLive(redis, PREFIX);
    expect(live.has(`gone-${run}`)).toBe(false);
    expect(diff(only(await expectedFromDb(db), [P1, P2]), only(live, [P1, P2]))).toEqual([]);
  });

  it('keeps a result the consumer applied while the rebuild was running', async () => {
    const u = newUser();
    await commit(u, P2, 2, 50);
    await rebuild(redis, db, PREFIX, async () => {
      // Between snapshot A and the RENAME: a better result commits and the consumer
      // applies its event to the old key. Without the GT top-up pass it would be lost.
      const late = await commit(u, P2, 5, 10);
      await applyEvents(redis, [late], PREFIX);
    });
    expect(Number(await redis.zscore(leaderboardKey(P2, PREFIX), String(u)))).toBe(rankValue(5, 10));
    expect(diff(only(await expectedFromDb(db), [P2]), only(await readLive(redis, PREFIX), [P2]))).toEqual([]);
  });

  it('reads the same values when numeric/bigint come back as strings (CLI pools)', async () => {
    const u = newUser();
    await commit(u, P2, 17, 1234);
    const raw = new pg.Client({
      connectionString: testDatabaseUrl(),
      types: { getTypeParser: () => (v: string) => v },
    });
    await raw.connect();
    try {
      const fromStrings = await expectedFromDb(raw);
      expect(fromStrings.get(P2)?.get(String(u))).toBe(rankValue(17, 1234));
      // Only this run's problem: other test files write the test DB in parallel.
      expect(only(fromStrings, [P2])).toEqual(only(await expectedFromDb(db), [P2]));
    } finally {
      await raw.end();
    }
  });
});

describe('analytics countEvents', () => {
  it('counts each submission once and counts repeats as duplicates', async () => {
    const r = withCountScript(createRedis('command'));
    const keys = { seen: `${PREFIX}seen`, dups: `${PREFIX}dups`, verdicts: (p: string) => `${PREFIX}verdicts:${p}` };
    const ev = (id: string, verdict: string): JudgedEvent =>
      ({ submissionId: id, userId: 1, problemId: P1, verdict, score: 0, instructions: 0, judgedAt: '' });
    const batch = [ev('s1', 'ACCEPTED'), ev('s2', 'WRONG_ANSWER'), ev('s1', 'ACCEPTED'), ev('s3', 'ACCEPTED'), ev('s2', 'WRONG_ANSWER')];
    try {
      const res = await countEvents(r, batch, keys);
      expect(res).toEqual({ counted: 3, duplicates: 2 });
      // Replaying the whole batch (consumer restarted before committing offsets).
      expect(await countEvents(r, batch, keys)).toEqual({ counted: 0, duplicates: 5 });
      expect(await r.hgetall(keys.verdicts(P1))).toEqual({ ACCEPTED: '2', WRONG_ANSWER: '1' });
      expect(await r.get(keys.dups)).toBe('7');
    } finally {
      r.disconnect();
    }
  });
});

describe('cleanupOutbox', () => {
  it('deletes events older than the retention, in batches, and keeps newer ones', async () => {
    const u = newUser();
    const insert = (ageDays: number) => db.query(
      `INSERT INTO event_outbox (aggregateid, payload, created_at)
       VALUES ($1, '{}'::jsonb, now() - make_interval(days => $2))`, [String(u), ageDays]);
    for (const age of [8, 9, 10, 30, 6, 0]) await insert(age);

    const deleted = await cleanupOutbox(db, { ...loadConfig(), outboxRetentionDays: 7, outboxCleanupBatchSize: 2 });

    expect(deleted).toBeGreaterThanOrEqual(4);
    const { rows } = await db.query<{ age: number }>(
      `SELECT extract(day FROM now() - created_at)::int AS age FROM event_outbox WHERE aggregateid = $1 ORDER BY age`,
      [String(u)]);
    expect(rows.map((r) => r.age)).toEqual([0, 6]);
  });
});
