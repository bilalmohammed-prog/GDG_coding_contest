// Distributed rate limiter for POST /api/submit (ARCHITECTURE.md §3.3).
//
// Three layers, checked in this order so a rejected request spends no tokens further on:
//   1. global backpressure: reject (503) while the BullMQ waiting count is at or above
//      QUEUE_MAX_WAITING. Fails CLOSED: protects the workers.
//   2. per IP   (rl:ip:<addr>):   429 when the bucket is empty. Fails OPEN.
//   3. per user (rl:user:<id>):   429 when the bucket is empty. Fails OPEN.
// The buckets live in Redis and are updated by one Lua script (rateLimit.lua), so all
// API replicas share them and the check-and-take is atomic.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { NextFunction, Request, Response } from 'express';
import type { Redis } from 'ioredis';
import type { Config } from '../shared/config.js';
import { getLogger } from '../shared/logger.js';

// Next to this module in src/ (tsx) and in dist/ (copied by `npm run build`).
const SCRIPT = readFileSync(new URL('./rateLimit.lua', import.meta.url), 'utf8');
const SCRIPT_SHA = createHash('sha1').update(SCRIPT).digest('hex');

export type BucketSpec = { capacity: number; perMinute: number };
export type TakeResult = { allowed: boolean; remaining: number; retryAfterMs: number };

// Loads the script once at start-up, so requests only send its SHA.
export async function loadRateLimitScript(redis: Redis): Promise<void> {
  await redis.script('LOAD', SCRIPT);
}

// Takes one token from the bucket at `key`. `nowMs` is for tests; by default the
// script uses Redis's clock. Falls back to loading the script on NOSCRIPT: after a
// Sentinel failover, or a Redis restart, the new primary may not have it.
export async function takeToken(redis: Redis, key: string, spec: BucketSpec, nowMs?: number): Promise<TakeResult> {
  const args = [String(spec.capacity), String(spec.perMinute / 60_000), nowMs === undefined ? '' : String(nowMs)];
  let reply: unknown;
  try {
    reply = await redis.evalsha(SCRIPT_SHA, 1, key, ...args);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('NOSCRIPT')) throw err;
    await loadRateLimitScript(redis);
    reply = await redis.evalsha(SCRIPT_SHA, 1, key, ...args);
  }
  const [allowed, remaining, retryAfterMs] = reply as [number, number, number];
  return { allowed: allowed === 1, remaining, retryAfterMs };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The BullMQ waiting count, read from Redis at most once per `cacheMs` (not once per
// request). If Redis can't be read, the last known value is used for up to `staleMs`,
// long enough to ride out a Sentinel failover (~6 s measured), so short blips keep
// accepting submits (§4.1). After that the depth is unknown: get() returns null and
// the limiter fails closed.
export class QueueDepth {
  private value: number | undefined;
  private okAt = -Infinity;
  private triedAt = -Infinity;
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly read: () => Promise<number>,
    private readonly opts: { cacheMs: number; staleMs: number; timeoutMs: number },
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<number | null> {
    if (this.now() - this.triedAt >= this.opts.cacheMs) {
      this.inflight ??= this.refresh().finally(() => { this.inflight = undefined; });
    }
    if (this.inflight) await this.inflight;
    if (this.value === undefined || this.now() - this.okAt > this.opts.staleMs) return null;
    return this.value;
  }

  private async refresh(): Promise<void> {
    this.triedAt = this.now();
    try {
      this.value = await withTimeout(this.read(), this.opts.timeoutMs, 'queue depth');
      this.okAt = this.now();
    } catch (err) {
      // Keep the previous value; get() decides whether it is still fresh enough.
      logThrottled('depth', `queue depth unavailable: ${(err as Error).message}`);
    }
  }
}

const log = getLogger('ratelimit');

// One log line per kind every 5 s: an outage would otherwise log once per request.
const lastLog = new Map<string, number>();
function logThrottled(kind: string, message: string): void {
  const now = Date.now();
  if (now - (lastLog.get(kind) ?? 0) < 5_000) return;
  lastLog.set(kind, now);
  log.error(message);
}

export type RateLimitDeps = {
  // Connection for the buckets: fails fast (commandTimeout, no offline queue) so a
  // down or frozen Redis costs at most RATE_LIMIT_TIMEOUT_MS before failing open.
  redis: Redis;
  // BullMQ waiting count (queue.getWaitingCount()).
  waitingCount: () => Promise<number>;
  cfg: Pick<Config,
    | 'rateLimitUserPerMin' | 'rateLimitUserBurst' | 'rateLimitIpPerMin' | 'rateLimitIpBurst'
    | 'rateLimitTimeoutMs' | 'queueMaxWaiting' | 'queueDepthCacheMs' | 'queueDepthStaleMs'
    | 'backpressureRetryAfterSeconds'>;
  now?: () => number;
  // Called once per refused request (metrics): 'ip' / 'user' for 429, 'backpressure' for 503.
  onReject?: (layer: 'ip' | 'user' | 'backpressure') => void;
};

type Layer = { name: 'ip' | 'user'; key: string; spec: BucketSpec };

export function createRateLimiter(deps: RateLimitDeps) {
  const { redis, cfg } = deps;
  const depth = new QueueDepth(
    deps.waitingCount,
    { cacheMs: cfg.queueDepthCacheMs, staleMs: cfg.queueDepthStaleMs, timeoutMs: cfg.rateLimitTimeoutMs },
    deps.now,
  );

  return async function rateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
    // 1. Global backpressure (fail closed). QUEUE_MAX_WAITING = 0 turns it off.
    if (cfg.queueMaxWaiting > 0) {
      const waiting = await depth.get();
      if (waiting === null || waiting >= cfg.queueMaxWaiting) {
        deps.onReject?.('backpressure');
        res.set('Retry-After', String(cfg.backpressureRetryAfterSeconds));
        res.status(503).json({
          error: waiting === null ? 'Queue state unknown, retry later' : 'Too many submissions waiting, retry later',
        });
        return;
      }
    }

    // 2–3. Token buckets (fail open). A per-minute rate of 0 turns a layer off. The user
    // layer only applies to a well-formed user_id; a malformed one gets a 400 next.
    const layers: Layer[] = [];
    if (cfg.rateLimitIpPerMin > 0) {
      layers.push({ name: 'ip', key: `rl:ip:${req.ip ?? 'unknown'}`, spec: { capacity: cfg.rateLimitIpBurst, perMinute: cfg.rateLimitIpPerMin } });
    }
    const userId = (req.body as { user_id?: unknown } | undefined)?.user_id;
    if (cfg.rateLimitUserPerMin > 0 && typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0) {
      layers.push({ name: 'user', key: `rl:user:${userId}`, spec: { capacity: cfg.rateLimitUserBurst, perMinute: cfg.rateLimitUserPerMin } });
    }

    let remaining: number | undefined;
    for (const layer of layers) {
      let result: TakeResult;
      try {
        result = await takeToken(redis, layer.key, layer.spec);
      } catch (err) {
        logThrottled(layer.name, `${layer.name} limit skipped (fail open): ${(err as Error).message}`);
        continue;
      }
      remaining = Math.min(remaining ?? Infinity, result.remaining);
      if (!result.allowed) {
        deps.onReject?.(layer.name);
        res.set('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        res.set('X-RateLimit-Remaining', '0');
        res.status(429).json({ error: `Rate limit exceeded (${layer.name}), retry later` });
        return;
      }
    }
    if (remaining !== undefined) res.set('X-RateLimit-Remaining', String(remaining));
    next();
  };
}
