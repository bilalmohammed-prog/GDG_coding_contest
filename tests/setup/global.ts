// Vitest global setup: creates and migrates the test database (tests/helpers/testDb.ts)
// before integration tests run. Skipped when no Postgres is reachable, so unit tests
// still run on their own.
import { migrate } from '../../scripts/migrate.js';
import { ensureTestDatabase } from '../helpers/testDb.js';

export default async function setup(): Promise<void> {
  let url: string;
  try {
    url = await ensureTestDatabase();
  } catch (err) {
    console.warn(`[test setup] no Postgres for the test database (${(err as Error).message}); integration tests will fail`);
    return;
  }
  await migrate(url);
}
