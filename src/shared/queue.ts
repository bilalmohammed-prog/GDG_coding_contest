import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from './config.js';

// The job carries only the id: the worker loads the code from Postgres, which
// stays the source of truth (ARCHITECTURE.md §3.2).
export type SubmissionJob = { submissionId: string };

export const redisConnection = new Redis(config.redisUrl, {
  maxRetriesPerRequest: null,
});

export const submissionQueue = new Queue<SubmissionJob>(config.queueName, {
  connection: redisConnection,
});

// jobId = submission id, so adding the same submission twice is a no-op while the
// old job still exists in Redis (BullMQ dedup).
export async function enqueueSubmission(submissionId: string): Promise<void> {
  await submissionQueue.add('eval-job', { submissionId }, {
    jobId: submissionId,
    attempts: config.jobAttempts,
    backoff: { type: 'exponential', delay: config.jobBackoffMs },
    removeOnComplete: { age: 3600 },
    removeOnFail: { age: 86400 },
  });
}
