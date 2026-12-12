// Cost of the rate limiter per submit (ARCHITECTURE.md §8, "rate limiter cost per request"):
//   - one token-bucket EVALSHA (one layer)
//   - the whole middleware: cached queue depth + IP bucket + user bucket
// Runs requests one at a time against REDIS_URL and prints p50/p95/p99 in ms. Buckets use
// random keys with a huge capacity, so nothing is ever rejected and nothing live is touched.
//
// Usage: REDIS_URL=redis://localhost:6380 npm run bench:ratelimit [-- -n 2000]
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { createRateLimiter, loadRateLimitScript, takeToken } from '../src/api/rateLimit.js';
import { config } from '../src/shared/config.js';
import { createRedis } from '../src/shared/redis.js';

function percentile(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

function report(name: string, samples: number[]): void {
  const s = [...samples].sort((a, b) => a - b);
  console.log(`${name.padEnd(36)} p50 ${percentile(s, 50).toFixed(3)} ms   p95 ${percentile(s, 95).toFixed(3)} ms   p99 ${percentile(s, 99).toFixed(3)} ms`);
}

const nArg = process.argv.indexOf('-n');
const n = nArg > 0 ? Number(process.argv[nArg + 1]) : 2000;

const redis = createRedis('limiter', { ...config, rateLimitTimeoutMs: 1000 });
await new Promise<void>((resolve) => redis.once('ready', () => resolve()));
await loadRateLimitScript(redis);

const spec = { capacity: 1_000_000_000, perMinute: 1 };
const bucketKey = `rl:bench:${randomUUID()}`;
const single: number[] = [];
for (let i = 0; i < n + 100; i++) {
  const t = performance.now();
  await takeToken(redis, bucketKey, spec);
  if (i >= 100) single.push(performance.now() - t); // skip warm-up
}

// The whole middleware with a fake request; the depth read is a Redis LLEN, like
// getWaitingCount(), and is cached for 1 s as in production.
const benchUser = 1_900_000_000 + Math.floor(Math.random() * 100_000_000);
const limiter = createRateLimiter({
  redis,
  waitingCount: () => redis.llen(`bull:${config.queueName}:wait`),
  cfg: { ...config, rateLimitUserBurst: spec.capacity, rateLimitIpBurst: spec.capacity, rateLimitIpPerMin: 1, rateLimitUserPerMin: 1 },
});
const req = { ip: `bench-${randomUUID()}`, body: { user_id: benchUser } } as unknown as Request;
const res = { set: () => res, status: () => res, json: () => res } as unknown as Response;
const full: number[] = [];
for (let i = 0; i < n + 100; i++) {
  let passed = false;
  const t = performance.now();
  await limiter(req, res, (() => { passed = true; }) as NextFunction);
  if (!passed) throw new Error('bench request was rejected');
  if (i >= 100) full.push(performance.now() - t);
}

console.log(`${n} sequential requests, Redis ${config.redisUrl}`);
report('one bucket (EVALSHA)', single);
report('middleware (depth + IP + user)', full);
const left = await Promise.all([`rl:ip:${req.ip}`, `rl:user:${benchUser}`].map((k) => redis.hget(k, "tokens")));
console.log(`tokens taken: ip ${spec.capacity - Math.ceil(Number(left[0]))}, user ${spec.capacity - Math.ceil(Number(left[1]))} (expected ${n + 100} each)`);
await redis.del(bucketKey, `rl:ip:${req.ip}`, `rl:user:${benchUser}`);
redis.disconnect();
