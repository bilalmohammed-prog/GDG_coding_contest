import pg from 'pg';
import { config } from './config.js';

// One pool per process. Postgres `numeric` (OID 1700) comes back as a string
// by default; scores are small decimals, so parse them to numbers.
pg.types.setTypeParser(1700, (value) => Number(value));

export const db = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
});

db.on('error', (err) => {
  // An idle client lost its connection; the pool replaces it. Log, don't crash.
  console.error('[db] idle client error:', err.message);
});
