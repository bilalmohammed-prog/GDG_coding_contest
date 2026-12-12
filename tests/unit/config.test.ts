import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/shared/config.js';

describe('loadConfig', () => {
  it('uses local defaults when env is empty', () => {
    const c = loadConfig({});
    expect(c.port).toBe(3000);
    expect(c.redisUrl).toBe('redis://localhost:6379');
    expect(c.workerConcurrency).toBe(4);
    expect(c.containerTimeoutSeconds).toBe(30);
    expect(c.jobDir).toBe('/tmp/judge-jobs');
  });

  it('reads overrides from env', () => {
    const c = loadConfig({ PORT: '8080', WORKER_CONCURRENCY: '4', JOB_DIR: '/x', DATABASE_URL: 'postgres://a/b' });
    expect(c.port).toBe(8080);
    expect(c.workerConcurrency).toBe(4);
    expect(c.jobDir).toBe('/x');
    expect(c.databaseUrl).toBe('postgres://a/b');
  });

  it('treats empty strings as unset', () => {
    expect(loadConfig({ PORT: '' }).port).toBe(3000);
  });

  it('rejects non-integer numbers', () => {
    expect(() => loadConfig({ WORKER_CONCURRENCY: 'ten' })).toThrow(/WORKER_CONCURRENCY/);
    expect(() => loadConfig({ PORT: '-1' })).toThrow(/PORT/);
  });
});

describe('loadConfig: Phase 1 settings', () => {
  it('defaults keep the lease longer than the container timeout', () => {
    const c = loadConfig({});
    expect(c.leaseSeconds).toBe(90);
    expect(c.leaseSeconds).toBeGreaterThan(c.containerTimeoutSeconds);
    expect(c.maxCodeLength).toBe(50_000);
    expect(c.jobAttempts).toBe(5);
  });
});

describe('loadConfig: Phase 2 settings', () => {
  it('defaults to a direct Redis connection and no fault injection', () => {
    const c = loadConfig({});
    expect(c.redisSentinels).toEqual([]);
    expect(c.redisSentinelName).toBe('judge-primary');
    expect(c.faultSkipEnqueue).toBe(0);
    expect(c.reconcilerIntervalSeconds).toBe(30);
    expect(c.reconcilerPendingAgeSeconds).toBe(120);
    expect(c.reconcilerGraceSeconds).toBe(30);
    expect(c.reconcilerMaxAttempts).toBe(5);
  });

  it('parses the Sentinel list', () => {
    const c = loadConfig({ REDIS_SENTINELS: 'sentinel-1:26379, sentinel-2:26379' });
    expect(c.redisSentinels).toEqual([
      { host: 'sentinel-1', port: 26379 },
      { host: 'sentinel-2', port: 26379 },
    ]);
    expect(() => loadConfig({ REDIS_SENTINELS: 'sentinel-1' })).toThrow(/REDIS_SENTINELS/);
  });

  it('accepts FAULT_SKIP_ENQUEUE only as a fraction', () => {
    expect(loadConfig({ FAULT_SKIP_ENQUEUE: '0.1' }).faultSkipEnqueue).toBe(0.1);
    expect(() => loadConfig({ FAULT_SKIP_ENQUEUE: '10' })).toThrow(/FAULT_SKIP_ENQUEUE/);
  });
});

describe('loadConfig: Phase 3 settings', () => {
  it('trusts no proxy unless TRUST_PROXY is set (compose sets 1, behind Nginx)', () => {
    expect(loadConfig({}).trustProxy).toBe(0);
    expect(loadConfig({ TRUST_PROXY: '1' }).trustProxy).toBe(1);
  });

  it('rate-limit defaults follow ARCHITECTURE.md §3.3', () => {
    const c = loadConfig({});
    expect([c.rateLimitUserPerMin, c.rateLimitUserBurst]).toEqual([5, 3]);
    expect([c.rateLimitIpPerMin, c.rateLimitIpBurst]).toEqual([30, 30]);
    expect(c.queueMaxWaiting).toBe(1000);
    expect(c.queueDepthCacheMs).toBe(1000);
  });

  it('trusts a stale queue depth for longer than a Sentinel failover (~6 s)', () => {
    expect(loadConfig({}).queueDepthStaleMs).toBeGreaterThan(6_000);
  });
});

describe('loadConfig: node capacity', () => {
  it('detects cores by default and never allows oversubscription unless asked', () => {
    const c = loadConfig({});
    expect(c.nodePhysicalCores).toBe(0);
    expect(c.allowCpuOversubscription).toBe(false);
    expect(loadConfig({ ALLOW_CPU_OVERSUBSCRIPTION: '1' }).allowCpuOversubscription).toBe(true);
    expect(loadConfig({ ALLOW_CPU_OVERSUBSCRIPTION: 'true' }).allowCpuOversubscription).toBe(true);
    expect(() => loadConfig({ ALLOW_CPU_OVERSUBSCRIPTION: 'yes' })).toThrow(/ALLOW_CPU_OVERSUBSCRIPTION/);
  });
});
