// Analytics consumer: counts verdicts per problem from submission.judged, in its own
// consumer group (`analytics`). It shows two properties of the event pipeline
// (ARCHITECTURE.md §3.7, §4.4):
//
//   * Independent consumers: it reads the same events as the leaderboard at its own
//     pace; stopping or slowing it doesn't affect the leaderboard.
//   * Idempotency under at-least-once delivery: HINCRBY alone would count a re-sent
//     event twice. countEvent.lua counts a submission only the first time it is seen
//     and counts the repeats separately, which is the measured number of duplicate
//     events absorbed (Kafka Connect restart test).
//
// Redis keys (derived, rebuildable from submission_log):
//   analytics:verdicts:{problemId}  hash verdict -> count
//   analytics:seen                  set of counted submission ids
//   analytics:duplicates            events skipped because already counted
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Consumer } from 'kafkajs';
import type { Redis } from 'ioredis';
import { config } from '../shared/config.js';
import type { Config } from '../shared/config.js';
import { createKafka, parseJudgedEvent, traceparentHeader } from '../shared/kafka.js';
import { recordConsumedEvents } from '../shared/tracing.js';
import type { JudgedEvent } from '../shared/kafka.js';
import { eventMetrics, initMetrics, startMetricsServer } from '../shared/metrics.js';
import { createRedis, describeRedis } from '../shared/redis.js';
import { getLogger } from '../shared/logger.js';

const log = getLogger('analytics');

const SCRIPT = readFileSync(new URL('./countEvent.lua', import.meta.url), 'utf8');

export type AnalyticsKeys = { seen: string; dups: string; verdicts: (problemId: string) => string };
export const ANALYTICS_KEYS: AnalyticsKeys = {
  seen: 'analytics:seen',
  dups: 'analytics:duplicates',
  verdicts: (problemId) => `analytics:verdicts:${problemId}`,
};

type CountingRedis = Redis & {
  countEvent(seen: string, verdicts: string, dups: string, submissionId: string, verdict: string): Promise<number>;
};

export function withCountScript(redis: Redis): CountingRedis {
  if (!('countEvent' in redis)) redis.defineCommand('countEvent', { numberOfKeys: 3, lua: SCRIPT });
  return redis as CountingRedis;
}

/** Counts a batch; returns how many were new and how many were duplicates. */
export async function countEvents(
  redis: CountingRedis,
  events: readonly JudgedEvent[],
  keys: AnalyticsKeys = ANALYTICS_KEYS,
): Promise<{ counted: number; duplicates: number }> {
  let counted = 0;
  let duplicates = 0;
  // Sequential per batch keeps it simple; the script is one round trip per event.
  for (const e of events) {
    const isNew = await redis.countEvent(keys.seen, keys.verdicts(e.problemId), keys.dups, e.submissionId, e.verdict || 'UNKNOWN');
    if (isNew === 1) counted++;
    else duplicates++;
  }
  return { counted, duplicates };
}

export async function startAnalytics(redis: CountingRedis, cfg: Config = config): Promise<Consumer> {
  const consumer = createKafka(`analytics-${process.pid}`, cfg).consumer({ groupId: cfg.analyticsGroup });
  await consumer.connect();
  await consumer.subscribe({ topic: cfg.kafkaTopic, fromBeginning: true });
  await consumer.run({
    eachBatchAutoResolve: false,
    eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
      if (!isRunning() || isStale()) return;
      const batchStart = Date.now();
      const parsed = batch.messages.map((m) => ({ m, e: parseJudgedEvent(m.value) }));
      const events = parsed.map((p) => p.e).filter((e): e is JudgedEvent => e !== null);
      const { counted, duplicates } = await countEvents(redis, events);
      recordConsumedEvents(cfg.analyticsGroup, parsed.flatMap(({ m, e }) => (e
        ? [{ submissionId: e.submissionId, traceparent: traceparentHeader(m), judgedAt: e.judgedAt, appendedAt: Number(m.timestamp) }]
        : [])), batchStart, Date.now(), false); // the leaderboard records the Debezium hop
      const metrics = eventMetrics();
      metrics.events.inc({ group: cfg.analyticsGroup, result: 'counted' }, counted);
      metrics.events.inc({ group: cfg.analyticsGroup, result: 'duplicate' }, duplicates);
      const now = Date.now();
      for (const e of events) {
        const judgedAt = Date.parse(e.judgedAt);
        if (Number.isFinite(judgedAt)) metrics.commitToApply.observe({ group: cfg.analyticsGroup }, (now - judgedAt) / 1000);
      }
      if (duplicates > 0) {
        log.info(`partition ${batch.partition}: ${counted} counted, ${duplicates} duplicate event(s) absorbed`);
      }
      const last = batch.messages.at(-1);
      if (last) resolveOffset(last.offset);
      await commitOffsetsIfNecessary();
      await heartbeat();
    },
  });
  return consumer;
}

async function main(): Promise<void> {
  initMetrics('analytics');
  const metricsServer = startMetricsServer(config.metricsPort);
  const redis = withCountScript(createRedis('command'));
  log.info(`consuming ${config.kafkaTopic} as group ${config.analyticsGroup}; redis: ${describeRedis()}`);
  let consumer: Consumer | null = null;
  const start = async (): Promise<void> => {
    try {
      consumer = await startAnalytics(redis);
      consumer.on(consumer.events.CRASH, (e) => {
        const restart = (e.payload as { restart?: boolean }).restart;
        log.error(`consumer crashed: ${e.payload.error.message} (restart by kafkajs: ${restart})`);
        if (!restart) setTimeout(() => void consumer?.disconnect().finally(() => void start()), 5_000);
      });
    } catch (err) {
      log.error(`consumer start failed: ${(err as Error).message}; retrying in 5 s`);
      setTimeout(() => void start(), 5_000);
    }
  };
  await start();
  const shutdown = async (signal: string) => {
    log.info(`${signal} received, stopping`);
    await consumer?.disconnect().catch(() => undefined);
    metricsServer.close();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main();
}
