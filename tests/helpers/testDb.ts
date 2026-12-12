// A separate database for integration tests that write results directly
// (commit_result, submissions): `<stack db>_test`, e.g. judge_test.
//
// Why: since Phase 4, every commit in the stack's database becomes a Kafka event that
// the live leaderboard applies. A test that commits and then deletes its rows would
// leave entries on the live board (and events in the topic) with nothing behind them
// in Postgres. Debezium captures only the stack's database, so commits in this one
// never leave it. TEST_DATABASE_URL overrides the derived URL.
import pg from 'pg';
import { config } from '../../src/shared/config.js';

export function testDatabaseUrl(base: string = config.databaseUrl): string {
  const override = process.env.TEST_DATABASE_URL;
  if (override) return override;
  const url = new URL(base);
  url.pathname = `/${url.pathname.replace(/^\//, '') || 'postgres'}_test`;
  return url.toString();
}

/** Creates the test database if it doesn't exist (connects to the base database). */
export async function ensureTestDatabase(base: string = config.databaseUrl): Promise<string> {
  const target = testDatabaseUrl(base);
  const name = new URL(target).pathname.slice(1);
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) {
      await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`).catch((err: { code?: string }) => {
        if (err.code !== '42P04') throw err; // created concurrently
      });
    }
  } finally {
    await admin.end();
  }
  return target;
}
