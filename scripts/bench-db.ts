// Cost of the two Postgres statements Phase 1 adds to every submission (ARCHITECTURE.md §8):
//   - the submission_log insert the API does before enqueueing
//   - commit_result (conditional DONE + best-score max-merge + outbox insert)
// Runs them one at a time through a pg Pool and prints p50/p95/p99 in ms. Run it on an
// idle stack and again while load_test.py is running. Cleans up its own rows.
//
// Usage: npm run bench:db [-- -n 1000]
import { randomInt, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/shared/config.js';

const CODE = 'def topKFrequent(nums, k):\n    from collections import Counter\n    return [x for x, _ in Counter(nums).most_common(k)]\n';

function percentile(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

function summary(name: string, samples: number[]): string {
  const s = [...samples].sort((a, b) => a - b);
  const f = (x: number) => x.toFixed(2).padStart(7);
  return `${name.padEnd(22)} p50 ${f(percentile(s, 50))} ms   p95 ${f(percentile(s, 95))} ms   p99 ${f(percentile(s, 99))} ms   (n=${s.length})`;
}

export async function benchDb(n: number, databaseUrl = config.databaseUrl) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  // A user range of its own, so the rows can be removed afterwards.
  const userBase = randomInt(3_000_000_000, 4_000_000_000);
  const users: number[] = [];
  const insert: number[] = [];
  const commit: number[] = [];
  try {
    for (let i = 0; i < n; i++) {
      const userId = userBase + (i % 50); // repeated users exercise the max-merge update path
      users.push(userId);

      let t = performance.now();
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO submission_log (user_id, problem_id, idempotency_key, code, language)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [userId, 'top-k-frequent', randomUUID(), CODE, 'python'],
      );
      insert.push(performance.now() - t);

      const id = rows[0]!.id;
      await pool.query('SELECT claim_submission($1, $2, $3)', [id, 'bench', 90]);

      t = performance.now();
      await pool.query('SELECT commit_result($1, $2, $3, $4, $5)', [id, 'ACCEPTED', 10 + Math.random() * 7, randomInt(1e5, 1e6), null]);
      commit.push(performance.now() - t);
    }
    return { insert, commit };
  } finally {
    const ids = [...new Set(users)];
    await pool.query('DELETE FROM event_outbox WHERE aggregateid = ANY($1::text[])', [ids.map(String)]);
    await pool.query('DELETE FROM submissions WHERE user_id = ANY($1::bigint[])', [ids]);
    await pool.query('DELETE FROM submission_log WHERE user_id = ANY($1::bigint[])', [ids]);
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('-n');
  const n = i > -1 ? Number(process.argv[i + 1]) : 1000;
  benchDb(n)
    .then(({ insert, commit }) => {
      console.log(summary('submission_log insert', insert));
      console.log(summary('commit_result', commit));
    })
    .catch((err) => {
      console.error(`[bench-db] ${(err as Error).message}`);
      process.exit(1);
    });
}
