// Cleans up after a submit-only benchmark (scripts/bench-submit.sh):
//   1. obliterates the throwaway queue the API was pointed at (never the real one), then
//   2. closes every submission_log row created since <since> that isn't DONE through
//      mark_failed ('benchmark submission, not judged'). No row is deleted.
//
// Usage: npx tsx scripts/bench-cleanup.ts <bench-queue-name> <since ISO timestamp>
import { Queue } from 'bullmq';
import pg from 'pg';
import { config } from '../src/shared/config.js';
import { createRedis } from '../src/shared/redis.js';

const [queueName, since] = process.argv.slice(2);
if (!queueName || !since) throw new Error('usage: bench-cleanup.ts <bench-queue-name> <since>');
if (!queueName.startsWith('bench-') || queueName === config.queueName) {
  throw new Error(`refusing to obliterate "${queueName}": only throwaway bench-* queues`);
}

const connection = createRedis('command');
const queue = new Queue(queueName, { connection });
const before = await queue.getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed');
await queue.obliterate({ force: true });
console.log(`[bench-cleanup] obliterated ${queueName}:`, before);
await queue.close();
connection.disconnect(); // BullMQ doesn't close a connection it was given

const client = new pg.Client({ connectionString: config.databaseUrl });
await client.connect();
const { rows } = await client.query<{ marked: string; refused: string }>(
  `SELECT count(*) FILTER (WHERE ok) AS marked, count(*) FILTER (WHERE NOT ok) AS refused
     FROM (SELECT mark_failed(id, 'SYSTEM_ERROR', 'benchmark submission, not judged') AS ok
             FROM submission_log WHERE created_at >= $1 AND status <> 'DONE') m`,
  [since],
);
console.log(`[bench-cleanup] rows since ${since}: marked FAILED ${rows[0]?.marked}, refused ${rows[0]?.refused}`);
await client.end();
