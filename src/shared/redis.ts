// Redis connections for BullMQ (ARCHITECTURE.md §3.5).
//
// In compose, REDIS_SENTINELS is set: ioredis asks the Sentinels for the current
// primary and, after a failover, reconnects to the new one. On the host (dev, tests)
// it is empty and REDIS_URL is used directly.
import { Redis } from 'ioredis';
import type { RedisOptions } from 'ioredis';
import { config } from './config.js';
import type { Config } from './config.js';
import { getLogger } from './logger.js';

const log = getLogger('redis');

// ioredis's constructor types `replyMapping` more narrowly than RedisOptions does, which
// clashes under exactOptionalPropertyTypes; we never set it.
type Options = Omit<RedisOptions, 'replyMapping'>;

export type RedisRole =
  // Workers: BullMQ's blocking commands require maxRetriesPerRequest: null (a command
  // waits for the connection to come back instead of failing).
  | 'blocking'
  // API and reconciler: fail a command after one retry, so a Redis outage surfaces as
  // an error the caller handles (the row is in Postgres; the reconciler retries).
  | 'command'
  // Rate-limit buckets: give up after RATE_LIMIT_TIMEOUT_MS, and fail at once while
  // disconnected (no offline queue), so a down or frozen Redis delays a request by at
  // most the timeout before the limiter fails open (ARCHITECTURE.md §3.3).
  | 'limiter';

export function redisOptions(role: RedisRole, cfg: Config = config): Options {
  const common: Options = {
    maxRetriesPerRequest: role === 'blocking' ? null : 1,
    ...(role === 'limiter' ? { commandTimeout: cfg.rateLimitTimeoutMs, enableOfflineQueue: false } : {}),
    // A client still talking to a demoted primary gets READONLY on writes: reconnect,
    // which asks Sentinel for the new primary.
    reconnectOnError: (err) => err.message.startsWith('READONLY'),
  };
  if (cfg.redisSentinels.length === 0) return common;
  return {
    ...common,
    sentinels: cfg.redisSentinels,
    name: cfg.redisSentinelName,
    // Subscribe to +switch-master and reconnect as soon as Sentinel announces a new
    // primary, instead of waiting for the old connection to time out.
    failoverDetector: true,
  };
}

// What to do when a client ends without being asked to: by default, exit so Docker
// restarts the service (every app service has `restart: unless-stopped`).
export type LostRedisHandler = (role: RedisRole) => void;

export const exitOnLostRedis: LostRedisHandler = (role) => {
  log.fatal({ role }, 'redis client closed for good (not by us); exiting so the service restarts');
  // Let pino flush the line first.
  setTimeout(() => process.exit(1), 100).unref();
};

export function createRedis(role: RedisRole, cfg: Config = config, onLost: LostRedisHandler = exitOnLostRedis): Redis {
  const options = redisOptions(role, cfg);
  const client = cfg.redisSentinels.length === 0
    ? new Redis(cfg.redisUrl, options)
    : new Redis(options);
  // Without a listener, ioredis logs every reconnect error as unhandled. Log tersely.
  client.on('error', (err: Error) => log.error({ role, err: err.message }, 'redis connection error'));

  // ioredis retries forever, so a client only reaches `end` when someone closes it.
  // When that isn't us, it's the ioredis Sentinel race seen in the Phase 5 demo: a
  // failover's +switch-master closes the connector during a Sentinel lookup, the
  // lookup then fails with "Connection is closed" and the client stays `end` for good
  // (the leaderboard crash-looped on it for 20 min while its healthcheck passed).
  // Restarting is the only way out, so exit and let Docker do it.
  let closedByUs = false;
  const quit = client.quit.bind(client);
  const disconnect = client.disconnect.bind(client);
  client.quit = ((...args: Parameters<Redis['quit']>) => {
    closedByUs = true;
    return quit(...args);
  }) as Redis['quit'];
  client.disconnect = (reconnect = false) => {
    if (!reconnect) closedByUs = true;
    disconnect(reconnect);
  };
  client.on('end', () => {
    if (!closedByUs) onLost(role);
  });
  return client;
}

export function describeRedis(cfg: Config = config): string {
  return cfg.redisSentinels.length === 0
    ? cfg.redisUrl
    : `sentinel ${cfg.redisSentinelName} via ${cfg.redisSentinels.map((s) => `${s.host}:${s.port}`).join(',')}`;
}
