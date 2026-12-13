// Correctness checks after a load (or chaos) run: ARCHITECTURE.md §8.
//
//   1. Every submission_log row is terminal (DONE or FAILED): nothing lost or stuck.
//   2. Every best score in `submissions` equals the maximum recomputed from the DONE
//      rows (higher score wins, fewer instructions breaks ties), and no best score
//      exists without a DONE row behind it.
//   3. Every DONE row has exactly one event_outbox row; no other row has any. Only
//      rows judged within the outbox retention (OUTBOX_RETENTION_DAYS, minus an hour
//      of margin) are checked: older events are deleted by the cleanup on purpose.
//      A DONE row's updated_at and its event's created_at are the same now(), set in
//      one commit_result transaction.
//   4. (v3) The Redis leaderboard equals the one derived from `submissions` (every
//      problem, every user, packed rank value). The leaderboard is eventually
//      consistent, so this check retries for up to --wait-leaderboard seconds
//      (default 30) before failing. Always over the whole board, whatever --since.
//
//   5. The Kafka consumer groups (leaderboard, analytics) have committed every event on
//      the topic: lag 0, retried for up to --wait-consumers seconds (default 30). Check
//      4 alone can pass with a dead leaderboard consumer when the unapplied events
//      happen not to beat anyone's best (seen in the Phase 5 demo: the consumer
//      crash-looped for 20 min after a Redis failover and verify still passed).
//      Skip it with --skip-consumers; Kafka being unreachable is a failure.
//
// 6. Reported, not checked: rows claimed more than once (attempts > 1), each a retry,
//    a lease takeover or a duplicate run, and how many duplicate RESULTS came of them
//    (DONE rows with more than one event; must be 0, which check 3 enforces). After a
//    chaos run it shows the recovery paths were actually exercised (DEMO.md Part D).
//
// Output: one ✔/✘ line per check, then the ℹ line; details under a failed check.
//
// Usage: npm run verify [-- --since <ISO timestamp>] [--wait-leaderboard <s>] [--skip-leaderboard]
//                         [--wait-consumers <s>] [--skip-consumers]
//        (exit code 1 on any failure; Redis from REDIS_URL, e.g. redis://localhost:6380)
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/shared/config.js';
import { createKafka } from '../src/shared/kafka.js';
import { createRedis } from '../src/shared/redis.js';
import { describeMismatch, diff, expectedFromDb, readLive } from '../src/leaderboard/store.js';
import type { Mismatch } from '../src/leaderboard/store.js';

export type Check = { name: string; note: string; failures: number; detail: string[] };
export type Report = { checks: Check[]; retried: number; maxAttempts: number | null; duplicateResults: number };

const SAMPLE = 5;

export async function verify(databaseUrl = config.databaseUrl, since?: string, retentionDays = config.outboxRetentionDays): Promise<Report> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // A REPEATABLE READ snapshot: all three checks see the same state.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const sinceTs = since ?? '-infinity';

    const counts = await client.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM submission_log WHERE created_at >= $1 GROUP BY status ORDER BY status`,
      [sinceTs],
    );
    const total = counts.rows.reduce((n, r) => n + r.n, 0);
    const terminal = counts.rows.filter((r) => r.status === 'DONE' || r.status === 'FAILED').reduce((n, r) => n + r.n, 0);
    const byStatus = counts.rows.map((r) => `${r.status} ${r.n}`).join(', ') || 'none';

    const retried = await client.query<{ n: number; max: number | null; by_status: string | null }>(
      `SELECT count(*)::int AS n, max(attempts) AS max,
              string_agg(DISTINCT status, ',') AS by_status
         FROM submission_log WHERE created_at >= $1 AND attempts > 1`,
      [sinceTs],
    );
    const r = retried.rows[0]!;

    const stuck = await client.query<{ id: string; status: string; attempts: number }>(
      `SELECT id, status, attempts FROM submission_log
        WHERE created_at >= $1 AND status NOT IN ('DONE', 'FAILED') ORDER BY created_at`,
      [sinceTs],
    );

    // Best score per (user, problem) recomputed from DONE rows with a positive score
    // (zero scores are never stored), compared with the submissions table both ways.
    // With --since, only pairs that had a DONE row in the window are compared.
    const scores = await client.query<{
      user_id: number; problem_id: string; expected: number | null; expected_instr: number | null;
      actual: number | null; actual_instr: number | null;
    }>(
      `WITH ranked AS (
         SELECT user_id, problem_id, score, instructions,
                row_number() OVER (PARTITION BY user_id, problem_id ORDER BY score DESC, instructions ASC) AS rn
           FROM submission_log
          WHERE status = 'DONE' AND score > 0
       ),
       expected AS (SELECT user_id, problem_id, score, instructions FROM ranked WHERE rn = 1),
       in_window AS (
         SELECT DISTINCT user_id, problem_id FROM submission_log WHERE created_at >= $1 AND status = 'DONE'
       )
       SELECT coalesce(e.user_id, s.user_id) AS user_id, coalesce(e.problem_id, s.problem_id) AS problem_id,
              e.score AS expected, e.instructions AS expected_instr,
              s.score AS actual, s.instruction_count AS actual_instr
         FROM expected e
         FULL OUTER JOIN submissions s ON s.user_id = e.user_id AND s.problem_id = e.problem_id
        WHERE ($1 = '-infinity'::timestamptz
               OR (coalesce(e.user_id, s.user_id), coalesce(e.problem_id, s.problem_id))
                  IN (SELECT user_id, problem_id FROM in_window))
          AND (e.score IS DISTINCT FROM s.score OR e.instructions IS DISTINCT FROM s.instruction_count)`,
      [sinceTs],
    );

    const events = await client.query<{ id: string; status: string | null; n: number }>(
      `SELECT l.id, l.status, count(o.id)::int AS n
         FROM submission_log l
         LEFT JOIN event_outbox o ON o.payload->>'submissionId' = l.id::text
        WHERE l.created_at >= $1
          AND (l.status <> 'DONE' OR l.updated_at >= now() - make_interval(days => $2) + interval '1 hour')
        GROUP BY l.id, l.status
       HAVING (l.status = 'DONE' AND count(o.id) <> 1) OR (l.status <> 'DONE' AND count(o.id) > 0)`,
      [sinceTs, retentionDays],
    );
    const orphanEvents = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM event_outbox o
        WHERE o.created_at >= $1
          AND NOT EXISTS (SELECT 1 FROM submission_log l WHERE l.id::text = o.payload->>'submissionId')`,
      [sinceTs],
    );
    await client.query('COMMIT');

    const stuckN = stuck.rowCount ?? 0;
    const mismatches = scores.rowCount ?? 0;
    const badEvents = (events.rowCount ?? 0) + orphanEvents.rows[0]!.n;
    return {
      checks: [
        {
          name: `${terminal}/${total} submissions reached DONE or FAILED`,
          note: `${stuckN} lost or stuck; ${byStatus}`,
          failures: stuckN,
          detail: stuck.rows.slice(0, SAMPLE).map((r) => `${r.id} ${r.status} attempts=${r.attempts}`),
        },
        {
          name: 'best scores match the recomputed maximum',
          note: `${mismatches} mismatches`,
          failures: mismatches,
          detail: scores.rows.slice(0, SAMPLE).map((r) =>
            `user=${r.user_id} ${r.problem_id}: expected ${r.expected}/${r.expected_instr}, stored ${r.actual}/${r.actual_instr}`),
        },
        {
          name: 'every DONE submission has exactly 1 event, every other none',
          note: `${badEvents} wrong; judged in the last ${retentionDays} days`,
          failures: badEvents,
          detail: [
            ...events.rows.slice(0, SAMPLE).map((r) => `${r.id} ${r.status}: ${r.n} events`),
            ...(orphanEvents.rows[0]!.n ? [`${orphanEvents.rows[0]!.n} events with no submission`] : []),
          ],
        },
      ],
      retried: r.n,
      maxAttempts: r.max,
      duplicateResults: events.rows.filter((e) => e.status === 'DONE' && e.n > 1).length,
    };
  } finally {
    await client.end();
  }
}

/**
 * Check 4: the Redis leaderboard against `submissions`. Retries until they match or
 * waitSeconds pass (the consumer may still be catching up after an outage).
 */
export async function verifyLeaderboard(databaseUrl = config.databaseUrl, waitSeconds = 30): Promise<Check> {
  const client = new pg.Client({ connectionString: databaseUrl });
  const redis = createRedis('command');
  await client.connect();
  const t0 = Date.now();
  let mismatches: Mismatch[] = [];
  let entries = 0;
  try {
    for (;;) {
      const expected = await expectedFromDb(client);
      entries = [...expected.values()].reduce((n, set) => n + set.size, 0);
      mismatches = diff(expected, await readLive(redis));
      if (mismatches.length === 0 || Date.now() - t0 >= waitSeconds * 1000) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    await client.end();
    redis.disconnect();
  }
  const waited = ((Date.now() - t0) / 1000).toFixed(1);
  return {
    name: 'Redis leaderboard matches the submissions table',
    note: `${mismatches.length} differences in ${entries} entries; waited ${waited} s`,
    failures: mismatches.length,
    detail: mismatches.slice(0, SAMPLE).map(describeMismatch),
  };
}

export type PartitionEnd = { partition: number; high: string; low: string };
export type PartitionCommit = { partition: number; offset: string };

/** Messages on the topic a group hasn't committed yet. No commit (-1) counts from low. */
export function groupLag(ends: readonly PartitionEnd[], commits: readonly PartitionCommit[]): number {
  const committed = new Map(commits.map((c) => [c.partition, Number(c.offset)]));
  let lag = 0;
  for (const e of ends) {
    const low = Number(e.low);
    const c = committed.get(e.partition) ?? -1;
    lag += Math.max(0, Number(e.high) - (c < 0 ? low : Math.max(c, low)));
  }
  return lag;
}

/**
 * Check 5: every consumer group has committed every event on the topic. Retries
 * until the lag is 0 or waitSeconds pass.
 */
export async function verifyConsumers(waitSeconds = 30, groups = [config.leaderboardGroup, config.analyticsGroup]): Promise<Check> {
  const name = 'Kafka consumers have applied every event';
  const admin = createKafka(`verify-${process.pid}`).admin();
  const t0 = Date.now();
  let lags: [string, number][] = [];
  try {
    await admin.connect();
    for (;;) {
      const ends = await admin.fetchTopicOffsets(config.kafkaTopic);
      lags = [];
      for (const groupId of groups) {
        const [topic] = await admin.fetchOffsets({ groupId, topics: [config.kafkaTopic] });
        lags.push([groupId, groupLag(ends, topic?.partitions ?? [])]);
      }
      if (lags.every(([, l]) => l === 0) || Date.now() - t0 >= waitSeconds * 1000) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (err) {
    return { name, note: `Kafka unreachable: ${(err as Error).message}`, failures: 1, detail: [] };
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
  const waited = ((Date.now() - t0) / 1000).toFixed(1);
  const behind = lags.filter(([, l]) => l > 0);
  return {
    name,
    note: `lag ${lags.map(([g, l]) => `${g}=${l}`).join(' ')}; waited ${waited} s`,
    failures: behind.length,
    detail: behind.map(([g, l]) => `group ${g} is ${l} events behind: is its consumer running? (docker compose logs ${g})`),
  };
}

/** The DEMO.md Part D screen: one ✔/✘ line per check, then the ℹ line. */
export function formatReport(checks: readonly Check[], report: Pick<Report, 'retried' | 'maxAttempts' | 'duplicateResults'>, since?: string): string {
  const width = Math.max(...checks.map((c) => c.name.length)) + 2;
  const lines = [`verify${since ? ` (submissions since ${since})` : ' (all submissions)'}`];
  for (const c of checks) {
    lines.push(`${c.failures === 0 ? '✔' : '✘'} ${c.name.padEnd(width)}(${c.note})`);
    for (const d of c.detail) lines.push(`    ${d}`);
  }
  lines.push(`ℹ ${report.retried} submissions were retried or taken over` +
    (report.retried ? ` (max ${report.maxAttempts} claims)` : '') +
    ` — ${report.duplicateResults} duplicate results`);
  const failed = checks.filter((c) => c.failures > 0).length;
  lines.push(failed === 0 ? 'PASS: all checks hold' : `FAIL: ${failed} check(s) failed`);
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : undefined;
  };
  const since = arg('--since');
  const wait = Number(arg('--wait-leaderboard') ?? 30);
  const skipLeaderboard = process.argv.includes('--skip-leaderboard');
  const waitConsumers = Number(arg('--wait-consumers') ?? 30);
  const skipConsumers = process.argv.includes('--skip-consumers');
  verify(config.databaseUrl, since)
    .then(async (report) => {
      const checks = [...report.checks];
      if (!skipLeaderboard) checks.push(await verifyLeaderboard(config.databaseUrl, wait));
      if (!skipConsumers) checks.push(await verifyConsumers(waitConsumers));
      console.log(formatReport(checks, report, since));
      process.exit(checks.every((c) => c.failures === 0) ? 0 : 1);
    })
    .catch((err) => {
      console.error(`[verify] ${(err as Error).message}`);
      process.exit(2);
    });
}
