// Kafka clients for the event consumers (ARCHITECTURE.md §3.7). Only consumers live
// in this codebase: events are published by Debezium from the outbox (CLAUDE.md
// invariant #4), never by the API or workers.
import { Kafka, logLevel } from 'kafkajs';
import { config } from './config.js';
import type { Config } from './config.js';

export function createKafka(clientId: string, cfg: Config = config): Kafka {
  return new Kafka({
    clientId,
    brokers: cfg.kafkaBrokers,
    logLevel: logLevel.WARN,
    // Keep reconnecting while Kafka is down (the 2-minute outage test): the consumer
    // resumes from its committed offset when the broker is back.
    retry: { initialRetryTime: 500, maxRetryTime: 10_000, retries: Number.MAX_SAFE_INTEGER },
  });
}

/** One submission.judged event: the outbox payload written by commit_result. */
export type JudgedEvent = {
  submissionId: string;
  userId: number;
  problemId: string;
  verdict: string;
  score: number;
  instructions: number | null;
  judgedAt: string;
};

/**
 * Parses a Kafka message value. With the outbox router's expand.json.payload the value
 * is the payload object; without it, a JSON string holding it. Accepts both. Returns
 * null for anything that isn't a judged event (logged by the caller, never retried).
 */
export function parseJudgedEvent(value: Buffer | null): JudgedEvent | null {
  if (value === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(value.toString('utf8'));
    if (typeof data === 'string') data = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const e = data as Record<string, unknown>;
  const userId = typeof e.userId === 'string' ? Number(e.userId) : e.userId;
  const score = typeof e.score === 'string' ? Number(e.score) : e.score;
  const instructions = typeof e.instructions === 'string' ? Number(e.instructions) : e.instructions;
  if (typeof e.submissionId !== 'string' || typeof e.problemId !== 'string') return null;
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId)) return null;
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  if (instructions !== null && instructions !== undefined && typeof instructions !== 'number') return null;
  return {
    submissionId: e.submissionId,
    userId,
    problemId: e.problemId,
    verdict: typeof e.verdict === 'string' ? e.verdict : '',
    score,
    instructions: typeof instructions === 'number' ? instructions : null,
    judgedAt: typeof e.judgedAt === 'string' ? e.judgedAt : '',
  };
}
