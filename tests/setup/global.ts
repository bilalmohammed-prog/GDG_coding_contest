// Vitest global setup: creates and migrates the test database (tests/helpers/testDb.ts)
// before integration tests run.
//
// No Postgres listening at all: skipped with a warning, so unit tests still run on
// their own. Any other connection error (wrong password, missing database...) means
// something IS listening there but it isn't the compose Postgres, typically a native
// Postgres on 5432 because DATABASE_URL wasn't set (CLAUDE.md "Gotchas"). That stops the
// run: otherwise every integration test fails later with a misleading error.
import { migrate } from '../../scripts/migrate.js';
import { config } from '../../src/shared/config.js';
import { ensureTestDatabase } from '../helpers/testDb.js';

const NOTHING_LISTENING = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH']);

export default async function setup(): Promise<void> {
  const where = new URL(config.databaseUrl);
  const target = `${where.hostname}:${where.port || '5432'}${where.pathname}`;
  let url: string;
  try {
    url = await ensureTestDatabase();
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code && NOTHING_LISTENING.has(e.code)) {
      console.warn(`[test setup] no Postgres at ${target} (${e.code}); integration tests will fail, unit tests run`);
      return;
    }
    throw new Error(
      `[test setup] a server at ${target} refused the test connection (${e.code ?? ''} ${e.message}). ` +
        'It is probably not the compose Postgres: set DATABASE_URL (and REDIS_URL) to the compose ports, ' +
        'e.g. DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge REDIS_URL=redis://localhost:6380 ' +
        '(LOCAL_SETUP.md).',
    );
  }
  await migrate(url);
}
