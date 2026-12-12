// The reconciler (src/reconciler/reconciler.ts) against the real Postgres and Redis.
//
// Isolation from the running stack:
//   - jobs go to a throwaway queue (test-reconciler-<uuid>) that no worker reads;
//   - the test holds the reconciler's advisory lock for its whole run, so the live
//     reconciler skips its passes and never sees the test's stale rows. Session
//     advisory locks are re-entrant, so reconcileOnce on the same client still runs.
//
// Needs a migrated database (DATABASE_URL) and a Redis (REDIS_URL, e.g.
// redis://localhost:6380 for the stack's primary).
import { randomInt, randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reconcileOnce } from '../../src/reconciler/reconciler.js';
import { config, loadConfig } from '../../src/shared/config.js';
import { createSubmissionQueue, enqueueSubmission } from '../../src/shared/queue.js';
import type { SubmissionJob } from '../../src/shared/queue.js';
import { createRedis } from '../../src/shared/redis.js';

const cfg = {
  ...loadConfig(),
  reconcilerPendingAgeSeconds: 60,
  reconcilerGraceSeconds: 30,
  reconcilerMaxAttempts: 5,
};
const queue = createSubmissionQueue(`test-reconciler-${randomUUID()}`);
// Manual processing (no processor): lets the test put jobs into active/completed/failed.
const worker = new Worker<SubmissionJob>(queue.name, null, { connection: createRedis('blocking'), autorun: false });
const client = new pg.Client({ connectionString: config.databaseUrl });
const userId = randomInt(1_000_000, 2_000_000_000);

beforeAll(async () => {
  await client.connect();
  // The live reconciler holds the lock only during a pass: wait for a gap.
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [cfg.reconcilerLockKey]);
    if (rows[0]?.ok) break;
    if (Date.now() > deadline) throw new Error('could not take the reconciler lock');
    await new Promise((r) => setTimeout(r, 200));
  }
  await queue.waitUntilReady();
});

afterAll(async () => {
  await client.query('DELETE FROM submission_log WHERE user_id = $1', [userId]);
  await client.query('SELECT pg_advisory_unlock_all()');
  await client.end();
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
});

type Setup =
  | { status: 'PENDING'; ageSeconds: number; attempts?: number }
  | { status: 'RUNNING'; leaseExpiredSecondsAgo: number; attempts?: number };

/** A submission_log row, backdated to look stale (test setup only). */
async function row(setup: Setup): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO submission_log (user_id, problem_id, idempotency_key, code, language, status, attempts,
                                 worker_id, lease_until, updated_at)
     VALUES ($1, 'top-k-frequent', $2, 'def f(): pass', 'python', $3, $4,
             CASE WHEN $3 = 'RUNNING' THEN 'dead-worker:1' END,
             CASE WHEN $3 = 'RUNNING' THEN now() - make_interval(secs => $5) END,
             now() - make_interval(secs => $6))
     RETURNING id`,
    [
      userId, randomUUID(), setup.status, setup.attempts ?? 1,
      setup.status === 'RUNNING' ? setup.leaseExpiredSecondsAgo : 0,
      setup.status === 'PENDING' ? setup.ageSeconds : 3600,
    ],
  );
  return rows[0]!.id;
}

const status = async (id: string) =>
  (await client.query<{ status: string; verdict: string | null; error: string | null }>(
    'SELECT status, verdict, error FROM submission_log WHERE id = $1', [id],
  )).rows[0]!;

/** Add a job and take it with the manual worker: it is now active. */
async function activeJob(id: string) {
  await queue.drain(true); // getNextJob takes the oldest waiting job: make it ours
  // One attempt, so moveToFailed lands in the failed set instead of a retry.
  await queue.add('eval-job', { submissionId: id }, { jobId: id, attempts: 1 });
  const token = randomUUID();
  const job = await worker.getNextJob(token);
  if (!job || job.id !== id) throw new Error(`expected to take job ${id}, got ${job?.id}`);
  return { job, token };
}

const pass = () => reconcileOnce(client, queue, cfg);

describe('reconcileOnce', () => {
  it('re-queues a stale PENDING row that has no job (lost enqueue)', async () => {
    const id = await row({ status: 'PENDING', ageSeconds: 600 });
    expect(await queue.getJobState(id)).toBe('unknown');
    const s = await pass();
    expect(s.locked).toBe(true);
    expect(await queue.getJobState(id)).toBe('waiting');
    expect((await status(id)).status).toBe('PENDING');
  });

  it('re-queues a RUNNING row whose lease expired past the grace period (dead worker)', async () => {
    const id = await row({ status: 'RUNNING', leaseExpiredSecondsAgo: 120 });
    await pass();
    expect(await queue.getJobState(id)).toBe('waiting');
  });

  it('ignores rows that are not stale yet', async () => {
    const fresh = await row({ status: 'PENDING', ageSeconds: 5 });
    const inGrace = await row({ status: 'RUNNING', leaseExpiredSecondsAgo: 5 });
    await pass();
    expect(await queue.getJobState(fresh)).toBe('unknown');
    expect(await queue.getJobState(inGrace)).toBe('unknown');
  });

  it('leaves waiting, delayed and active jobs alone', async () => {
    const active = await row({ status: 'RUNNING', leaseExpiredSecondsAgo: 120 });
    const { job, token } = await activeJob(active);

    const waiting = await row({ status: 'PENDING', ageSeconds: 600 });
    await enqueueSubmission(queue, waiting);
    const delayed = await row({ status: 'PENDING', ageSeconds: 600 });
    await queue.add('eval-job', { submissionId: delayed }, { jobId: delayed, delay: 60_000 });

    // Same job objects afterwards (not removed and re-added): creation time unchanged.
    const created = async (id: string) => (await queue.getJob(id))?.timestamp;
    const before = [await created(active), await created(waiting), await created(delayed)];
    await pass();
    expect(await queue.getJobState(active)).toBe('active');
    expect(await queue.getJobState(waiting)).toBe('waiting');
    expect(await queue.getJobState(delayed)).toBe('delayed');
    expect([await created(active), await created(waiting), await created(delayed)]).toEqual(before);

    await job.moveToCompleted('done', token, false);
    await queue.remove(waiting);
    await queue.remove(delayed);
  });

  it('removes and re-adds a completed or failed job that blocks the jobId', async () => {
    const completed = await row({ status: 'PENDING', ageSeconds: 600 });
    const a = await activeJob(completed);
    await a.job.moveToCompleted('lost result', a.token, false);

    const failed = await row({ status: 'RUNNING', leaseExpiredSecondsAgo: 120 });
    const b = await activeJob(failed);
    await b.job.moveToFailed(new Error('mark_failed was lost'), b.token, false);

    expect(await queue.getJobState(completed)).toBe('completed');
    expect(await queue.getJobState(failed)).toBe('failed');
    // Proves the gotcha: a plain add is silently ignored while the old job exists.
    await enqueueSubmission(queue, completed);
    expect(await queue.getJobState(completed)).toBe('completed');

    const s = await pass();
    expect(s.readded).toBeGreaterThanOrEqual(2);
    expect(await queue.getJobState(completed)).toBe('waiting');
    expect(await queue.getJobState(failed)).toBe('waiting');
  });

  it('marks a row FAILED / SYSTEM_ERROR at the attempts cap and drops its queued job', async () => {
    const id = await row({ status: 'RUNNING', leaseExpiredSecondsAgo: 120, attempts: 5 });
    await enqueueSubmission(queue, id);
    const s = await pass();
    expect(s.failed).toBeGreaterThanOrEqual(1);
    expect(await status(id)).toMatchObject({ status: 'FAILED', verdict: 'SYSTEM_ERROR', error: 'gave up after 5 attempts (reconciler)' });
    expect(await queue.getJobState(id)).toBe('unknown');
  });

  it('does not fail a row a worker claimed after the scan (fail_stale_submission is conditional)', async () => {
    const id = await row({ status: 'PENDING', ageSeconds: 600, attempts: 5 });
    // A worker claims it between the reconciler's read and its write.
    expect((await client.query<{ r: string }>('SELECT claim_submission($1, $2, 90) AS r', [id, 'live-worker:1'])).rows[0]!.r)
      .toBe('CLAIMED');
    const { rows } = await client.query<{ ok: boolean }>('SELECT fail_stale_submission($1, $2, $3, $4) AS ok', [id, 'x', 60, 30]);
    expect(rows[0]!.ok).toBe(false);
    expect((await status(id)).status).toBe('RUNNING');
  });

  it('runs one pass at a time: another session cannot take the lock', async () => {
    const other = new pg.Client({ connectionString: config.databaseUrl });
    await other.connect();
    try {
      const s = await reconcileOnce(other, queue, cfg);
      expect(s).toMatchObject({ locked: false, stale: 0 });
    } finally {
      await other.end();
    }
  });
});
