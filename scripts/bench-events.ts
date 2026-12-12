// Event-pipeline latency (docs/benchmarks.md, Phase 4). Run it, then start a load test
// in another shell; it listens for --duration seconds.
//
//   npx tsx scripts/bench-events.ts [--duration <s>=120]
//
//   commit -> Kafka        broker append time (the topic uses LogAppendTime) minus
//                          judgedAt (now() in the commit_result transaction)
//   commit -> leaderboard  when the leaderboard consumer announced the batch on the
//                          pub/sub channel (after its ZADDs) minus judgedAt
//
// Reads Kafka from the host listener (KAFKA_BROKERS, default localhost:9094) in a
// throwaway consumer group starting at the end of the topic, so it changes nothing.
// judgedAt is the transaction's start, so both include the commit itself (~ms).
import { randomUUID } from 'node:crypto';
import { config } from '../src/shared/config.js';
import { createKafka, parseJudgedEvent } from '../src/shared/kafka.js';
import { createRedis } from '../src/shared/redis.js';
import type { UpdateMessage } from '../src/leaderboard/consumer.js';

const i = process.argv.indexOf('--duration');
const duration = Number(i > -1 ? process.argv[i + 1] : 120);

const toKafka: number[] = [];
const toBoard: number[] = [];

const sub = createRedis('command');
await sub.subscribe(config.leaderboardChannel);
sub.on('message', (_c: string, raw: string) => {
  const now = Date.now();
  const msg = JSON.parse(raw) as UpdateMessage;
  for (const t of msg.judgedAt) toBoard.push(now - Date.parse(t));
});

const group = `bench-events-${randomUUID().slice(0, 8)}`;
const kafka = createKafka(group);
const consumer = kafka.consumer({ groupId: group });
await consumer.connect();
await consumer.subscribe({ topic: config.kafkaTopic, fromBeginning: false });
await consumer.run({
  eachMessage: async ({ message }) => {
    const e = parseJudgedEvent(message.value);
    if (e) toKafka.push(Number(message.timestamp) - Date.parse(e.judgedAt));
  },
});
console.log(`[bench-events] listening for ${duration} s (group ${group}); start the load test now`);
await new Promise((r) => setTimeout(r, duration * 1000));

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const line = (name: string, xs: number[]) =>
  console.log(`[bench-events] ${name}: n=${xs.length} p50=${pct(xs, 50)} ms p95=${pct(xs, 95)} ms p99=${pct(xs, 99)} ms max=${pct(xs, 100)} ms`);
line('commit -> Kafka      ', toKafka);
line('commit -> leaderboard', toBoard);

await consumer.disconnect();
// Remove the throwaway group so it doesn't linger in the broker.
const admin = kafka.admin();
await admin.connect();
await admin.deleteGroups([group]).catch(() => undefined);
await admin.disconnect();
sub.disconnect();
process.exit(0);
