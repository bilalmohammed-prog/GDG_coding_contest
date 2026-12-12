// Rebuilds the leaderboard sorted sets from the `submissions` table (the source of
// truth), or with --check only compares them (exit 1 on any difference).
//
//   npm run leaderboard:rebuild               # recovery: Redis data lost, slot lost
//   npm run leaderboard:rebuild -- --check    # does the live board match the database?
//
// Safe while the consumer runs: see rebuild() in store.ts.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../shared/config.js';
import { createRedis } from '../shared/redis.js';
import { describeMismatch, diff, expectedFromDb, readLive, rebuild } from './store.js';

async function main(): Promise<number> {
  const check = process.argv.includes('--check');
  const client = new pg.Client({ connectionString: config.databaseUrl });
  const redis = createRedis('command');
  await client.connect();
  try {
    if (check) {
      const mismatches = diff(await expectedFromDb(client), await readLive(redis));
      console.log(`[rebuild] --check: ${mismatches.length} difference(s) between the leaderboard and submissions`);
      for (const m of mismatches.slice(0, 10)) console.log(`           ${describeMismatch(m)}`);
      return mismatches.length === 0 ? 0 : 1;
    }
    const t0 = Date.now();
    const { problems, entries } = await rebuild(redis, client);
    console.log(`[rebuild] rebuilt ${problems.length} problem(s), ${entries} entries in ${Date.now() - t0} ms`);
    // Browsers on these problems get a fresh snapshot.
    await redis.publish(config.leaderboardChannel, JSON.stringify({ problems, judgedAt: [] }));
    return 0;
  } finally {
    await client.end();
    redis.disconnect();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[rebuild] ${(err as Error).message}`);
      process.exit(2);
    });
}
