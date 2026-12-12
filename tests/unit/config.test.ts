import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/shared/config.js';

describe('loadConfig', () => {
  it('uses local defaults when env is empty', () => {
    const c = loadConfig({});
    expect(c.port).toBe(3000);
    expect(c.redisUrl).toBe('redis://localhost:6379');
    expect(c.workerConcurrency).toBe(10);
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
