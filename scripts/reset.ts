// Clears every submission between demo runs (DEMO.md Part B), so `verify` and the
// dashboards start from zero:
//
//   Postgres  TRUNCATE submission_log, submissions, event_outbox
//   Redis     the BullMQ queue (obliterated), leaderboard:*, analytics:*, rl:* keys
//
//   npm run reset -- --yes      (runs inside compose: always reaches the current Redis
//                                primary through Sentinel, even after a failover)
//
// Run it with no load going. Not reset, on purpose: Prometheus counters (dashboards
// use increase() over the time range), Jaeger traces, and the Kafka topic. The topic
// keeps the old events, but both consumer groups have already read past them, so
// nothing replays them; a NEW consumer group would (rebuild from `submissions` with
// `npm run leaderboard:rebuild` in that case).
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/shared/config.js';
import { createSubmissionQueue } from '../src/shared/queue.js';
import { createRedis } from '../src/shared/redis.js';

const KEY_PATTERNS = ['leaderboard:*', 'analytics:*', 'rl:*'];

export async function reset(databaseUrl = config.databaseUrl): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const before = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM submission_log');
    await client.query('TRUNCATE submission_log, submissions, event_outbox');
    console.log(`[reset] Postgres: truncated submission_log (${before.rows[0]!.n} rows), submissions, event_outbox`);
  } finally {
    await client.end();
  }

  const queue = createSubmissionQueue();
  const redis = createRedis('command');
  try {
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
    if ((counts.active ?? 0) > 0) console.warn(`[reset] ${counts.active} job(s) still active: a worker may commit after the reset`);
    await queue.obliterate({ force: true });
    console.log(`[reset] Redis: obliterated queue ${config.queueName} (${JSON.stringify(counts)})`);
    for (const pattern of KEY_PATTERNS) {
      let deleted = 0;
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        if (keys.length > 0) deleted += await redis.del(...keys);
      } while (cursor !== '0');
      console.log(`[reset] Redis: deleted ${deleted} ${pattern} key(s)`);
    }
  } finally {
    await queue.close();
    redis.disconnect();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--yes')) {
    console.error('[reset] deletes every submission, the queue and the leaderboard. Run again with --yes.');
    process.exit(2);
  }
  reset()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`[reset] ${(err as Error).message}`);
      process.exit(1);
    });
}
