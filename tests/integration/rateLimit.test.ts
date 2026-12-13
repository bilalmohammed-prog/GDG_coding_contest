// The token-bucket Lua script and the rate-limit middleware against a real Redis
// (REDIS_URL, e.g. redis://localhost:6380 for the stack's primary). Every test uses its
// own random keys, so it never touches live buckets.
import { randomInt, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRateLimiter, takeToken } from '../../src/api/rateLimit.js';
import type { RateLimitDeps } from '../../src/api/rateLimit.js';
import { loadConfig } from '../../src/shared/config.js';
import { createRedis } from '../../src/shared/redis.js';

const cfg = loadConfig();
const redises: Redis[] = [];

async function connect(c = cfg): Promise<Redis> {
  const r = createRedis('limiter', c);
  redises.push(r);
  // The limiter connection has no offline queue: wait until it is ready.
  await new Promise<void>((resolve, reject) => {
    r.once('ready', () => resolve());
    setTimeout(() => reject(new Error('Redis not ready')), 5000);
  });
  return r;
}

let redis: Redis;
beforeAll(async () => { redis = await connect(); });
afterAll(() => { for (const r of redises) r.disconnect(); });

const key = () => `rl:test:${randomUUID()}`;
const T0 = 1_800_000_000_000;
const userSpec = { capacity: 3, perMinute: 5 }; // one token every 12 s

describe('rateLimit.lua (token bucket)', () => {
  it('allows a burst of `capacity`, then refuses with the time to the next token', async () => {
    const k = key();
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await takeToken(redis, k, userSpec, T0));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false, false]);
    expect(results.map((r) => r.remaining)).toEqual([2, 1, 0, 0, 0]);
    expect(results[3]!.retryAfterMs).toBe(12_000);
  });

  it('refills at the configured rate', async () => {
    const k = key();
    for (let i = 0; i < 3; i++) await takeToken(redis, k, userSpec, T0);
    const half = await takeToken(redis, k, userSpec, T0 + 6_000);
    expect(half.allowed).toBe(false);
    expect(half.retryAfterMs).toBe(6_000);
    expect((await takeToken(redis, k, userSpec, T0 + 12_000)).allowed).toBe(true);
    expect((await takeToken(redis, k, userSpec, T0 + 12_001)).allowed).toBe(false);
  });

  it('never refills above capacity, and a clock going backwards refills nothing', async () => {
    const k = key();
    await takeToken(redis, k, userSpec, T0);
    const later = await takeToken(redis, k, userSpec, T0 + 3_600_000);
    expect(later.remaining).toBe(2); // full (3) after an hour, minus this token
    await takeToken(redis, k, userSpec, T0 + 3_600_000);
    await takeToken(redis, k, userSpec, T0 + 3_600_000);
    expect((await takeToken(redis, k, userSpec, T0)).allowed).toBe(false);
  });

  it('expires the key once the bucket would be full again', async () => {
    const k = key();
    await takeToken(redis, k, userSpec, T0);
    const ttl = await redis.pttl(k);
    expect(ttl).toBeGreaterThan(12_000);
    expect(ttl).toBeLessThanOrEqual(13_000);
  });

  it('uses Redis time when no clock is passed', async () => {
    const k = key();
    expect((await takeToken(redis, k, userSpec)).remaining).toBe(2);
  });

  it('gives the last token to exactly one of many concurrent callers', async () => {
    const clients = await Promise.all(Array.from({ length: 5 }, () => connect()));
    for (const capacity of [1, 20]) {
      const k = key();
      const spec = { capacity, perMinute: 1 };
      const results = await Promise.all(
        Array.from({ length: 100 }, (_, i) => takeToken(clients[i % clients.length]!, k, spec, T0)),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(capacity);
    }
  });

  it('reloads the script after NOSCRIPT (e.g. a new primary after failover)', async () => {
    const k = key();
    // Only this script's SHA is affected for the live stack: BullMQ falls back to EVAL too.
    await redis.script('FLUSH');
    expect((await takeToken(redis, k, userSpec, T0)).allowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------

type Harness = { url: string; close: () => Promise<void> };

async function serve(deps: Partial<Omit<RateLimitDeps, 'cfg'>> & { cfg?: Partial<RateLimitDeps['cfg']> }): Promise<Harness> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  const limiter = createRateLimiter({
    redis: deps.redis ?? redis,
    waitingCount: deps.waitingCount ?? (async () => 0),
    cfg: {
      rateLimitUserPerMin: 5, rateLimitUserBurst: 3, rateLimitIpPerMin: 0, rateLimitIpBurst: 30,
      rateLimitTimeoutMs: 100, queueMaxWaiting: 100, queueDepthCacheMs: 1000, queueDepthStaleMs: 10_000,
      backpressureRetryAfterSeconds: 5,
      ...deps.cfg,
    },
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.onReject ? { onReject: deps.onReject } : {}),
  });
  app.post('/submit', limiter, (_req, res) => { res.status(202).json({ ok: true }); });
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/submit`, close: () => new Promise((r) => server.close(() => r())) };
}

function post(url: string, userId: number, ip = '203.0.113.1') {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ user_id: userId }),
  });
}

describe('rate-limit middleware', () => {
  it('per user: accepts the burst, then 429 with Retry-After and X-RateLimit-Remaining', async () => {
    const h = await serve({});
    const user = randomInt(1_000_000, 2_000_000_000);
    const responses = [];
    for (let i = 0; i < 5; i++) responses.push(await post(h.url, user));
    expect(responses.map((r) => r.status)).toEqual([202, 202, 202, 429, 429]);
    expect(responses.map((r) => r.headers.get('x-ratelimit-remaining'))).toEqual(['2', '1', '0', '0', '0']);
    const retry = Number(responses[3]!.headers.get('retry-after'));
    expect(retry).toBeGreaterThanOrEqual(11);
    expect(retry).toBeLessThanOrEqual(12);
    // Another user is unaffected.
    expect((await post(h.url, user + 1)).status).toBe(202);
    await h.close();
  });

  it('reports each refusal once, by layer (rate_limit_rejections_total)', async () => {
    const rejected: string[] = [];
    let waiting = 0;
    const h = await serve({ waitingCount: async () => waiting, onReject: (layer) => rejected.push(layer) });
    const user = randomInt(1_000_000, 2_000_000_000);
    for (let i = 0; i < 4; i++) await post(h.url, user);
    expect(rejected).toEqual(['user']);
    await h.close();
    waiting = 1000;
    const full = await serve({ waitingCount: async () => waiting, onReject: (layer) => rejected.push(layer) });
    expect((await post(full.url, user + 1)).status).toBe(503);
    expect(rejected).toEqual(['user', 'backpressure']);
    await full.close();
  });

  it('per IP: many user ids from one address share one bucket', async () => {
    const h = await serve({ cfg: { rateLimitIpPerMin: 30, rateLimitIpBurst: 4 } });
    const ip = `198.51.100.${randomInt(1, 255)}-${randomUUID()}`; // unique key per run
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await post(h.url, randomInt(1, 2_000_000_000), ip)).status);
    expect(statuses).toEqual([202, 202, 202, 202, 429, 429]);
    await h.close();
  });

  it('global: 503 with Retry-After while the queue is at the threshold, no tokens spent', async () => {
    let waiting = 100;
    let t = 0;
    const h = await serve({ waitingCount: async () => waiting, now: () => t });
    const user = randomInt(1_000_000, 2_000_000_000);
    const full = await post(h.url, user);
    expect(full.status).toBe(503);
    expect(full.headers.get('retry-after')).toBe('5');
    waiting = 99;
    t += 1000; // past the 1 s depth cache
    const ok = await post(h.url, user);
    expect(ok.status).toBe(202);
    expect(ok.headers.get('x-ratelimit-remaining')).toBe('2'); // the 503 took no token
    await h.close();
  });

  it('fails open for user/IP buckets when Redis is unreachable, within the timeout', async () => {
    const dead = createRedis('limiter', { ...cfg, redisSentinels: [], redisUrl: 'redis://127.0.0.1:1' });
    redises.push(dead);
    const h = await serve({ redis: dead, cfg: { rateLimitIpPerMin: 30 } });
    const started = Date.now();
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await post(h.url, 42)).status);
    expect(statuses).toEqual([202, 202, 202, 202, 202]);
    expect(Date.now() - started).toBeLessThan(2000);
    await h.close();
  });

  it('fails closed for the global limit once the depth is stale', async () => {
    let up = true;
    let t = 0;
    const h = await serve({
      waitingCount: async () => { if (!up) throw new Error('redis down'); return 0; },
      now: () => t,
      cfg: { rateLimitUserPerMin: 0 },
    });
    expect((await post(h.url, 1)).status).toBe(202);
    up = false;
    t += 6_000; // a failover's worth of outage: last known depth still used
    expect((await post(h.url, 1)).status).toBe(202);
    t += 5_000; // past QUEUE_DEPTH_STALE_MS
    const closed = await post(h.url, 1);
    expect(closed.status).toBe(503);
    expect(((await closed.json()) as { error: string }).error).toMatch(/unknown/);
    await h.close();
  });
});
