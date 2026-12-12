// BullMQ worker: judges each submission, then saves the best score.
import { Worker } from 'bullmq';
import type { Job } from 'bullmq';
import { config } from '../shared/config.js';
import { db } from '../shared/db.js';
import { redisConnection } from '../shared/queue.js';
import { judgeSubmission } from './judge.js';

type SubmissionJob = {
  code: string;
  language: string;
  problemId: string;
  user_id: number;
  timestamp: number;
};

// ------------------------------------------------------------
// Ported from the hosted (pre-rewrite) version with the SAME logic: read the
// current best, compare in Node, then upsert if better.
//
// Known race (fixed in Phase 1 by commit_result): two jobs for the
// same user can both read the old row, and the slower write wins
// even if its score is worse. Errors are logged, not thrown, as before.
// ------------------------------------------------------------
async function saveIfBetter(jobId: string, userId: number, problemId: string, score: number, instructions: number) {
  try {
    const { rows } = await db.query<{ score: number; instruction_count: number | null }>(
      'SELECT score, instruction_count FROM submissions WHERE user_id = $1 AND problem_id = $2',
      [userId, problemId],
    );
    const existing = rows[0];
    console.log(`[DB] Job #${jobId} user=${userId} score=${score} instructions=${instructions}`);

    const isBetter =
      !existing ||
      score > existing.score ||
      (score === existing.score && instructions < (existing.instruction_count ?? Infinity));
    if (!isBetter) return;

    await db.query(
      `INSERT INTO submissions (user_id, problem_id, score, instruction_count)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, problem_id)
       DO UPDATE SET score = EXCLUDED.score, instruction_count = EXCLUDED.instruction_count`,
      [userId, problemId, score, instructions],
    );
    console.log(`[DB] UPSERT SUCCESS job=${jobId} user=${userId} score=${score}`);
  } catch (err) {
    console.error(`[Worker] Failed to persist submission #${jobId}:`, (err as Error).message);
  }
}

export const worker = new Worker<SubmissionJob>(
  config.queueName,
  async (job: Job<SubmissionJob>) => {
    const { code, language, problemId, user_id } = job.data;
    const jobId = job.id ?? 'unknown';
    console.log(`[Worker PID=${process.pid}] Executing submission #${jobId} (problem=${problemId})`);

    const result = await judgeSubmission({ jobId, code, language, problemId });

    // Zero-score results are never stored (unchanged behaviour).
    if (result.score > 0) {
      await saveIfBetter(jobId, user_id, problemId, result.score, result.instructions);
    }

    console.log(
      `[Worker] Finished #${jobId}: ${result.status} | Score: ${result.score} | ` +
      `Instructions: ${result.instructions} | Error: ${result.error}`,
    );
    return result;
  },
  { connection: redisConnection, concurrency: config.workerConcurrency },
);

async function shutdown(signal: string) {
  console.log(`[Worker] ${signal} received, closing`);
  await worker.close();
  await db.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
