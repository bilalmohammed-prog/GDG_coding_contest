import pg from 'pg';
import { config } from './config.js';
import { getLogger } from './logger.js';

// One pool per process. Postgres `numeric` (OID 1700) comes back as a string
// by default; scores are small decimals, so parse them to numbers.
pg.types.setTypeParser(1700, (value) => Number(value));
// `bigint` (OID 20) also comes back as a string. Ours (ids, user ids,
// instruction counts) stay far below 2^53; refuse rather than round if not.
pg.types.setTypeParser(20, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint ${value} exceeds Number.MAX_SAFE_INTEGER`);
  return n;
});

export const db = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
});

db.on('error', (err) => {
  // An idle client lost its connection; the pool replaces it. Log, don't crash.
  getLogger('db').error({ err: err.message }, 'idle client error');
});
