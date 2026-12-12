// Did every judged result reach the consumers? For the Kafka / Kafka Connect chaos
// runs (ARCHITECTURE.md §4.4).
//
//   npx tsx scripts/events-check.ts --since <ISO> [--wait <s>=120]
//
// For DONE rows judged since --since, counts the ones the analytics consumer hasn't
// seen yet (analytics:seen holds every counted submission id). Waits until that is 0
// or --wait passes. Prints the duplicate events the analytics consumer has absorbed
// so far (analytics:duplicates). Exit 1 if events are still missing.
import pg from 'pg';
import { config } from '../src/shared/config.js';
import { createRedis } from '../src/shared/redis.js';
import { ANALYTICS_KEYS } from '../src/analytics/consumer.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const since = arg('--since');
const wait = Number(arg('--wait') ?? 120);
if (!since) {
  console.error('usage: events-check.ts --since <ISO timestamp> [--wait <s>]');
  process.exit(2);
}

const client = new pg.Client({ connectionString: config.databaseUrl });
const redis = createRedis('command');
await client.connect();
const t0 = Date.now();
let missing = 0;
let total = 0;
for (;;) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM submission_log WHERE status = 'DONE' AND updated_at >= $1`, [since]);
  total = rows.length;
  missing = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const ids = rows.slice(i, i + 1000).map((r) => r.id);
    if (ids.length === 0) continue;
    const seen = await redis.smismember(ANALYTICS_KEYS.seen, ...ids);
    missing += seen.filter((s) => s === 0).length;
  }
  if (missing === 0 || Date.now() - t0 > wait * 1000) break;
  await new Promise((r) => setTimeout(r, 1000));
}
const duplicates = Number((await redis.get(ANALYTICS_KEYS.dups)) ?? 0);
console.log(`[events] judged since ${since}: ${total}; not yet consumed: ${missing} (after ${((Date.now() - t0) / 1000).toFixed(1)} s); ` +
  `duplicate events absorbed by analytics (all time): ${duplicates}`);
await client.end();
redis.disconnect();
process.exit(missing === 0 ? 0 : 1);
