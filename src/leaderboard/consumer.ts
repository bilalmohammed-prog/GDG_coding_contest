// Leaderboard service (ARCHITECTURE.md §3.10): consumes submission.judged in consumer
// group `leaderboard`, keeps `leaderboard:{problemId}` sorted sets in Redis, and serves
// the live page over HTTP + WebSocket (ws.ts) in the same process.
//
// Per batch: ZADD … GT every event (idempotent, order-independent), PUBLISH the changed
// problems, and only then mark the offsets as processed. A crash before that replays
// the batch, which changes nothing: at-least-once delivery, exactly-once effect.
import { fileURLToPath } from 'node:url';
import type { Consumer, EachBatchPayload } from 'kafkajs';
import type { Redis } from 'ioredis';
import { config } from '../shared/config.js';
import type { Config } from '../shared/config.js';
import { createKafka, parseJudgedEvent, traceparentHeader } from '../shared/kafka.js';
import { recordConsumedEvents } from '../shared/tracing.js';
import type { ConsumedEvent } from '../shared/tracing.js';
import type { JudgedEvent } from '../shared/kafka.js';
import { eventMetrics, initMetrics } from '../shared/metrics.js';
import { createRedis, describeRedis } from '../shared/redis.js';
import { applyEvents, entryFor } from './store.js';
import { startLeaderboardServer } from './ws.js';
import { getLogger } from '../shared/logger.js';

const log = getLogger('leaderboard');

/** What the consumer announces on the pub/sub channel after each batch. */
export type UpdateMessage = { problems: string[]; judgedAt: string[] };

export async function handleBatch(
  { batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }: EachBatchPayload,
  redis: Redis,
  cfg: Config = config,
): Promise<void> {
  if (!isRunning() || isStale()) return;
  const metrics = eventMetrics();
  const group = cfg.leaderboardGroup;
  const batchStart = Date.now();
  const events: JudgedEvent[] = [];
  const traced: ConsumedEvent[] = [];
  for (const message of batch.messages) {
    const event = parseJudgedEvent(message.value);
    if (event) {
      events.push(event);
      traced.push({ submissionId: event.submissionId, traceparent: traceparentHeader(message), judgedAt: event.judgedAt, appendedAt: Number(message.timestamp) });
    }
    else {
      metrics.events.inc({ group, result: 'invalid' });
      log.error(`${batch.topic}/${batch.partition}@${message.offset}: not a judged event, skipped`);
    }
  }

  // Throws on a Redis error: offsets stay unresolved and kafkajs retries the batch.
  const touched = await applyEvents(redis, events);
  const now = Date.now();
  recordConsumedEvents(group, traced, batchStart, now);
  for (const e of events) {
    metrics.events.inc({ group, result: 'applied' });
    const judgedAt = Date.parse(e.judgedAt);
    if (Number.isFinite(judgedAt)) metrics.commitToApply.observe({ group }, (now - judgedAt) / 1000);
  }
  if (touched.size > 0) {
    const update: UpdateMessage = {
      problems: [...touched],
      judgedAt: events.filter((e) => entryFor(e) !== null).map((e) => e.judgedAt),
    };
    // Best effort: browsers miss one push at worst, the sets are already correct.
    await redis.publish(cfg.leaderboardChannel, JSON.stringify(update)).catch((err: Error) =>
      log.error(`publish failed: ${err.message}`));
  }

  const last = batch.messages.at(-1);
  if (last) resolveOffset(last.offset);
  await commitOffsetsIfNecessary();
  await heartbeat();
}

export async function startConsumer(redis: Redis, cfg: Config = config): Promise<Consumer> {
  const consumer = createKafka(`leaderboard-${process.pid}`, cfg).consumer({ groupId: cfg.leaderboardGroup });
  await consumer.connect();
  // A new group starts at the beginning of the topic: the board is built by replay.
  await consumer.subscribe({ topic: cfg.kafkaTopic, fromBeginning: true });
  await consumer.run({
    eachBatchAutoResolve: false,
    eachBatch: (payload) => handleBatch(payload, redis, cfg),
  });
  return consumer;
}

async function main(): Promise<void> {
  initMetrics('leaderboard');
  const redis = createRedis('command');
  const server = await startLeaderboardServer(config);
  log.info(
    `consuming ${config.kafkaTopic} as group ${config.leaderboardGroup} from ${config.kafkaBrokers.join(',')}; ` +
    `http+ws on :${config.leaderboardPort}; redis: ${describeRedis()}`,
  );

  let consumer: Consumer | null = null;
  // kafkajs gives up on a consumer after a non-retriable error (e.g. a long broker
  // outage during a rebalance): log it and start a fresh one.
  const start = async (): Promise<void> => {
    try {
      consumer = await startConsumer(redis);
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
    await server.close();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main();
}
