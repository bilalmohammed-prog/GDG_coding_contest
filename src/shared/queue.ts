import { Queue } from 'bullmq';
import type { JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import { getLogger } from './logger.js';
import { createRedis } from './redis.js';

const log = getLogger('queue');

// The job carries only the id (and the trace context): the worker loads the code from
// Postgres, which stays the source of truth (ARCHITECTURE.md §3.2).
export type SubmissionJob = { submissionId: string; traceparent?: string };
export type SubmissionQueue = Queue<SubmissionJob>;

export const JOB_NAME = 'eval-job';

export function jobOptions(submissionId: string): JobsOptions {
  return {
    // jobId = submission id, so adding the same submission twice is a no-op while
    // the old job still exists in Redis (BullMQ dedup).
    jobId: submissionId,
    attempts: config.jobAttempts,
    backoff: { type: 'exponential', delay: config.jobBackoffMs },
    removeOnComplete: { age: 3600 },
    removeOnFail: { age: 86400 },
  };
}

// Producers (API, reconciler) use a 'command' connection: a Redis outage fails the
// add instead of blocking the caller forever.
export function createSubmissionQueue(
  name: string = config.queueName,
  connection: Redis = createRedis('command'),
): SubmissionQueue {
  const queue = new Queue<SubmissionJob>(name, { connection });
  // Terse log instead of a stack trace per reconnect during a Redis failover.
  queue.on('error', (err) => log.error({ queue: name, err: err.message }, 'queue connection error'));
  return queue;
}

export async function enqueueSubmission(queue: SubmissionQueue, submissionId: string, traceparent?: string | null): Promise<void> {
  await queue.add(JOB_NAME, traceparent ? { submissionId, traceparent } : { submissionId }, jobOptions(submissionId));
}
