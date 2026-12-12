// Correctness checks after a load (or chaos) run: ARCHITECTURE.md §8.
//
//   1. Every submission_log row is terminal (DONE or FAILED): nothing lost or stuck.
//   2. Every best score in `submissions` equals the maximum recomputed from the DONE
//      rows (higher score wins, fewer instructions breaks ties), and no best score
//      exists without a DONE row behind it.
//   3. Every DONE row has exactly one event_outbox row; no other row has any.
//
// Also reported, not checked (v2): rows claimed more than once (attempts > 1). Each
// is a retry, a lease takeover or a duplicate run that the claim / conditional commit
// absorbed; after a chaos run it shows the recovery paths were actually exercised.
//
// Usage: npm run verify [-- --since <ISO timestamp>]   (exit code 1 on any failure)
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/shared/config.js';

type Check = { name: string; failures: number; detail: string[] };

const SAMPLE = 5;

export async function verify(databaseUrl = config.databaseUrl, since?: string): Promise<Check[]> {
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
    console.log(`[verify] rows: ${counts.rows.map((r) => `${r.status}=${r.n}`).join(' ') || 'none'}`);

    const retried = await client.query<{ n: number; max: number | null; by_status: string | null }>(
      `SELECT count(*)::int AS n, max(attempts) AS max,
              string_agg(DISTINCT status, ',') AS by_status
         FROM submission_log WHERE created_at >= $1 AND attempts > 1`,
      [sinceTs],
    );
    const r = retried.rows[0]!;
    console.log(`[verify] claimed more than once (absorbed retries/duplicates): ${r.n}` +
      (r.n ? `, max attempts ${r.max}, now ${r.by_status}` : ''));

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
        GROUP BY l.id, l.status
       HAVING (l.status = 'DONE' AND count(o.id) <> 1) OR (l.status <> 'DONE' AND count(o.id) > 0)`,
      [sinceTs],
    );
    const orphanEvents = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM event_outbox o
        WHERE o.created_at >= $1
          AND NOT EXISTS (SELECT 1 FROM submission_log l WHERE l.id::text = o.payload->>'submissionId')`,
      [sinceTs],
    );
    await client.query('COMMIT');

    return [
      {
        name: 'every row terminal (DONE/FAILED)',
        failures: stuck.rowCount ?? 0,
        detail: stuck.rows.slice(0, SAMPLE).map((r) => `${r.id} ${r.status} attempts=${r.attempts}`),
      },
      {
        name: 'best scores match recomputed maximum',
        failures: scores.rowCount ?? 0,
        detail: scores.rows.slice(0, SAMPLE).map((r) =>
          `user=${r.user_id} ${r.problem_id}: expected ${r.expected}/${r.expected_instr}, stored ${r.actual}/${r.actual_instr}`),
      },
      {
        name: 'one outbox event per DONE row, none otherwise',
        failures: (events.rowCount ?? 0) + orphanEvents.rows[0]!.n,
        detail: [
          ...events.rows.slice(0, SAMPLE).map((r) => `${r.id} ${r.status}: ${r.n} events`),
          ...(orphanEvents.rows[0]!.n ? [`${orphanEvents.rows[0]!.n} events with no submission`] : []),
        ],
      },
    ];
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--since');
  const since = i > -1 ? process.argv[i + 1] : undefined;
  verify(config.databaseUrl, since)
    .then((checks) => {
      for (const c of checks) {
        console.log(`[verify] ${c.failures === 0 ? 'PASS' : 'FAIL'}  ${c.name}${c.failures ? ` (${c.failures})` : ''}`);
        for (const d of c.detail) console.log(`           ${d}`);
      }
      process.exit(checks.every((c) => c.failures === 0) ? 0 : 1);
    })
    .catch((err) => {
      console.error(`[verify] ${(err as Error).message}`);
      process.exit(2);
    });
}
