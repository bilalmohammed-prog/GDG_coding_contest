// Version skew (ARCHITECTURE.md §4.3): a newer API accepted a problem the running
// workers don't know. The API itself would reject it (400), so the row and job are
// written directly, as a newer API would have. Against the running stack's workers.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/db.js';
import { createSubmissionQueue, jobOptions, JOB_NAME } from '../../src/shared/queue.js';

const queue = createSubmissionQueue();

afterAll(async () => {
  await queue.close();
  await db.end();
});

describe('version skew', () => {
  it('a problem the worker does not know is retried as an infra error, never committed as a verdict', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO submission_log (user_id, problem_id, idempotency_key, code, language)
       VALUES ($1, 'problem-from-a-newer-api', $2, 'def solve(): pass', 'python') RETURNING id`,
      [randomInt(1_000_000, 2_000_000_000), randomUUID()],
    );
    const id = rows[0]!.id;
    await queue.add(JOB_NAME, { submissionId: id }, jobOptions(id));

    try {
      // First attempt fails with VersionSkew; the job waits in `delayed` for its retry.
      // 90 s: with the k3d workers at 0, KEDA has to start one first (~34 s measured).
      let job = await queue.getJob(id);
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && (job?.attemptsMade ?? 0) < 1) {
        await new Promise((r) => setTimeout(r, 200));
        job = await queue.getJob(id);
      }
      expect(job?.attemptsMade).toBeGreaterThanOrEqual(1);
      expect(job?.failedReason).toMatch(/Unknown problemId problem-from-a-newer-api/);
      expect(await queue.getJobState(id)).toMatch(/delayed|waiting|active/);

      // The lease was released and nothing was committed.
      const row = (await db.query<{ status: string; verdict: string | null }>(
        'SELECT status, verdict FROM submission_log WHERE id = $1', [id],
      )).rows[0]!;
      expect(row.verdict).toBeNull();
      expect(['PENDING', 'RUNNING']).toContain(row.status);
    } finally {
      // Clean up: no more retries, and close the row (never delete submission_log rows).
      await queue.remove(id).catch(() => undefined);
      await db.query('SELECT mark_failed($1, $2, $3)', [id, 'SYSTEM_ERROR', 'integration test: version skew, not judged']);
    }
  });
});
