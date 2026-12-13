// The submission_log state machine (migrations/0004_functions.sql), tested directly
// against Postgres: duplicate commits, leases, concurrent best-score merges.
//
// Runs in the test database (<DATABASE_URL's db>_test, tests/helpers/testDb.ts), not
// the stack's: its commits would otherwise reach the live leaderboard through Kafka.
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
// For its numeric/bigint type parsers (global in pg), as in the services.
import '../../src/shared/db.js';
import { testDatabaseUrl } from '../helpers/testDb.js';

const db = new pg.Pool({ connectionString: testDatabaseUrl() });

const PROBLEM = 'top-k-frequent';
// These tests leave rows RUNNING or FAILED on purpose; remove them afterwards so
// `npm run verify` on the same database only sees real traffic.
const users: number[] = [];
const newUser = () => {
  const id = randomInt(1_000_000, 2_000_000_000);
  users.push(id);
  return id;
};

afterAll(async () => {
  await db.query('DELETE FROM event_outbox WHERE aggregateid = ANY($1::text[])', [users.map(String)]);
  await db.query('DELETE FROM submissions WHERE user_id = ANY($1::bigint[])', [users]);
  await db.query('DELETE FROM submission_log WHERE user_id = ANY($1::bigint[])', [users]);
  await db.end();
});

async function insertSubmission(userId: number): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO submission_log (user_id, problem_id, idempotency_key, code, language)
     VALUES ($1, $2, $3, 'def f(): pass', 'python') RETURNING id`,
    [userId, PROBLEM, randomUUID()],
  );
  return rows[0]!.id;
}

const claim = async (id: string, worker: string, leaseSeconds = 90) =>
  (await db.query<{ r: string }>('SELECT claim_submission($1, $2, $3) AS r', [id, worker, leaseSeconds])).rows[0]!.r;

const commit = async (id: string, verdict: string, score: number, instr: number, error = '') =>
  (await db.query<{ r: boolean }>('SELECT commit_result($1, $2, $3, $4, $5) AS r', [id, verdict, score, instr, error])).rows[0]!.r;

const row = async (id: string) =>
  (await db.query<{ status: string; attempts: number; worker_id: string | null; verdict: string | null; score: number | null }>(
    'SELECT status, attempts, worker_id, verdict, score FROM submission_log WHERE id = $1', [id],
  )).rows[0]!;

const best = async (userId: number) =>
  (await db.query<{ score: number; instruction_count: number }>(
    'SELECT score, instruction_count FROM submissions WHERE user_id = $1 AND problem_id = $2', [userId, PROBLEM],
  )).rows[0];

const outboxCount = async (id: string) =>
  (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM event_outbox WHERE payload->>'submissionId' = $1`, [id])).rows[0]!.n;

describe('claim_submission', () => {
  it('claims a PENDING row, then reports RUNNING to a second worker', async () => {
    const id = await insertSubmission(newUser());
    expect(await claim(id, 'w1')).toBe('CLAIMED');
    expect(await claim(id, 'w2')).toBe('RUNNING');
    expect(await row(id)).toMatchObject({ status: 'RUNNING', attempts: 1, worker_id: 'w1' });
  });

  it('lets another worker take over once the lease expires', async () => {
    const id = await insertSubmission(newUser());
    expect(await claim(id, 'w1', 1)).toBe('CLAIMED');
    expect(await claim(id, 'w2')).toBe('RUNNING');
    await new Promise((r) => setTimeout(r, 1_200));
    // A takeover is reported as such (lease_takeovers_total, migration 0007).
    expect(await claim(id, 'w2')).toBe('TAKEN_OVER');
    expect(await row(id)).toMatchObject({ status: 'RUNNING', attempts: 2, worker_id: 'w2' });
  });

  it('reports DONE for a judged row and MISSING for an unknown id', async () => {
    const id = await insertSubmission(newUser());
    await claim(id, 'w1');
    await commit(id, 'ACCEPTED', 15, 100);
    expect(await claim(id, 'w2')).toBe('DONE');
    expect(await claim(randomUUID(), 'w1')).toBe('MISSING');
  });
});

describe('commit_result', () => {
  it('duplicate commit: true then false, one outbox row, best score unchanged', async () => {
    const user = newUser();
    const id = await insertSubmission(user);
    await claim(id, 'w1');
    expect(await commit(id, 'ACCEPTED', 15, 100)).toBe(true);
    expect(await commit(id, 'ACCEPTED', 16.5, 50)).toBe(false);

    expect(await outboxCount(id)).toBe(1);
    expect(await best(user)).toEqual({ score: 15, instruction_count: 100 });
    expect(await row(id)).toMatchObject({ status: 'DONE', verdict: 'ACCEPTED', score: 15 });
  });

  it('zero score: committed and emitted, but not stored as a best score', async () => {
    const user = newUser();
    const id = await insertSubmission(user);
    await claim(id, 'w1');
    expect(await commit(id, 'WRONG_ANSWER', 0, 0, 'Wrong answer on test case 1')).toBe(true);
    expect(await outboxCount(id)).toBe(1);
    expect(await best(user)).toBeUndefined();
  });

  it('equal score with fewer instructions replaces the best; more instructions does not', async () => {
    const user = newUser();
    for (const instr of [500, 300, 400]) {
      const id = await insertSubmission(user);
      await claim(id, 'w1');
      await commit(id, 'ACCEPTED', 12, instr);
    }
    expect(await best(user)).toEqual({ score: 12, instruction_count: 300 });
  });

  it('50 concurrent commits for one user: best row equals the maximum', async () => {
    const user = newUser();
    // Distinct scores in random order; ties on score broken by instructions.
    const results = Array.from({ length: 50 }, (_, i) => ({ score: 1 + (i % 25) * 0.5, instr: 1_000 + randomInt(0, 10_000) }));
    const ids = await Promise.all(results.map(() => insertSubmission(user)));
    await Promise.all(ids.map((id) => claim(id, 'w1')));

    const committed = await Promise.all(ids.map((id, i) => commit(id, 'ACCEPTED', results[i]!.score, results[i]!.instr)));
    expect(committed.every(Boolean)).toBe(true);

    const maxScore = Math.max(...results.map((r) => r.score));
    const minInstrAtMax = Math.min(...results.filter((r) => r.score === maxScore).map((r) => r.instr));
    expect(await best(user)).toEqual({ score: maxScore, instruction_count: minInstrAtMax });
  });
});

describe('trace context (migration 0008)', () => {
  it("commit_result copies the row's traceparent into the outbox event", async () => {
    const tp = `00-${randomUUID().replace(/-/g, '')}-b7ad6b7169203331-01`;
    const id = await insertSubmission(newUser());
    await db.query('UPDATE submission_log SET traceparent = $2 WHERE id = $1', [id, tp]);
    await claim(id, 'w1');
    expect(await commit(id, 'ACCEPTED', 15, 100)).toBe(true);
    const { rows } = await db.query<{ traceparent: string | null }>(
      `SELECT traceparent FROM event_outbox WHERE payload->>'submissionId' = $1`, [id]);
    expect(rows).toEqual([{ traceparent: tp }]);
  });

  it('writes NULL when the submission has no trace (tracing off)', async () => {
    const id = await insertSubmission(newUser());
    await claim(id, 'w1');
    await commit(id, 'WRONG_ANSWER', 0, 50);
    const { rows } = await db.query<{ traceparent: string | null }>(
      `SELECT traceparent FROM event_outbox WHERE payload->>'submissionId' = $1`, [id]);
    expect(rows).toEqual([{ traceparent: null }]);
  });
});

describe('release_submission / mark_failed', () => {
  it('only the lease holder can release; released rows are claimable again', async () => {
    const id = await insertSubmission(newUser());
    await claim(id, 'w1');
    expect((await db.query('SELECT release_submission($1, $2) AS r', [id, 'w2'])).rows[0].r).toBe(false);
    expect((await db.query('SELECT release_submission($1, $2) AS r', [id, 'w1'])).rows[0].r).toBe(true);
    expect(await row(id)).toMatchObject({ status: 'PENDING', worker_id: null, attempts: 1 });
    expect(await claim(id, 'w2')).toBe('CLAIMED');
  });

  it('marks FAILED without an event, never overwrites DONE, and a late real verdict still wins', async () => {
    const id = await insertSubmission(newUser());
    await claim(id, 'w1');
    expect((await db.query('SELECT mark_failed($1, $2, $3) AS r', [id, 'SYSTEM_ERROR', 'docker down'])).rows[0].r).toBe(true);
    expect(await row(id)).toMatchObject({ status: 'FAILED', verdict: 'SYSTEM_ERROR' });
    expect(await outboxCount(id)).toBe(0);

    expect(await commit(id, 'ACCEPTED', 15, 100)).toBe(true);
    expect((await db.query('SELECT mark_failed($1, $2, $3) AS r', [id, 'SYSTEM_ERROR', 'late'])).rows[0].r).toBe(false);
    expect(await row(id)).toMatchObject({ status: 'DONE', verdict: 'ACCEPTED' });
  });
});
