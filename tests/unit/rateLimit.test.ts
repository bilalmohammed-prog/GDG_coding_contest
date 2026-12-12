// QueueDepth: the cached, staleness-bounded queue depth behind global backpressure.
import { describe, expect, it } from 'vitest';
import { QueueDepth } from '../../src/api/rateLimit.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

const opts = { cacheMs: 1000, staleMs: 10_000, timeoutMs: 50 };

describe('QueueDepth', () => {
  it('reads Redis at most once per cacheMs', async () => {
    const c = clock();
    let reads = 0;
    const depth = new QueueDepth(async () => { reads++; return 7; }, opts, c.now);
    expect(await depth.get()).toBe(7);
    expect(await depth.get()).toBe(7);
    c.advance(999);
    expect(await depth.get()).toBe(7);
    expect(reads).toBe(1);
    c.advance(1);
    await depth.get();
    expect(reads).toBe(2);
  });

  it('shares one read between concurrent callers', async () => {
    let reads = 0;
    const depth = new QueueDepth(async () => { reads++; await new Promise((r) => setTimeout(r, 10)); return 3; }, opts);
    const results = await Promise.all(Array.from({ length: 20 }, () => depth.get()));
    expect(results).toEqual(Array(20).fill(3));
    expect(reads).toBe(1);
  });

  it('keeps the last value through a short outage, then fails closed (null)', async () => {
    const c = clock();
    let up = true;
    const depth = new QueueDepth(async () => { if (!up) throw new Error('down'); return 5; }, opts, c.now);
    expect(await depth.get()).toBe(5);
    up = false;
    c.advance(6_000); // a Sentinel failover: still within staleMs
    expect(await depth.get()).toBe(5);
    c.advance(4_000); // exactly staleMs since the last good read
    expect(await depth.get()).toBe(5);
    c.advance(1);
    expect(await depth.get()).toBeNull();
    up = true;
    c.advance(1_000);
    expect(await depth.get()).toBe(5);
  });

  it('is unknown (null) until the first successful read', async () => {
    const depth = new QueueDepth(async () => { throw new Error('down'); }, opts);
    expect(await depth.get()).toBeNull();
  });

  it('counts a read that hangs past timeoutMs as failed', async () => {
    const depth = new QueueDepth(() => new Promise<number>(() => {}), opts);
    const started = Date.now();
    expect(await depth.get()).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
