// src/shared/metrics.ts: per-registry metric sets and the bare /metrics server.
import type { AddressInfo } from 'node:net';
import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import { apiMetrics, initMetrics, startMetricsServer, workerMetrics } from '../../src/shared/metrics.js';

describe('metrics', () => {
  it('creates each metric set once per registry', () => {
    const reg = new Registry();
    expect(workerMetrics(reg)).toBe(workerMetrics(reg));
    expect(workerMetrics(new Registry())).not.toBe(workerMetrics(reg));
  });

  it('labels every series with the service and serves the text format', async () => {
    const reg = new Registry();
    initMetrics('worker', reg);
    const m = workerMetrics(reg);
    m.leaseTakeovers.inc();
    m.duplicateCommits.inc(2);
    m.jobs.inc({ outcome: 'committed', verdict: 'ACCEPTED' });
    m.timeToVerdict.observe(4.2);

    const server = startMetricsServer(0, reg);
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('lease_takeovers_total{service="worker"} 1');
      expect(text).toContain('commit_duplicates_total{service="worker"} 2');
      expect(text).toContain('judge_jobs_completed_total{outcome="committed",verdict="ACCEPTED",service="worker"} 1');
      expect(text).toMatch(/time_to_verdict_seconds_bucket\{le="5",service="worker"\} 1/);
      expect(text).toContain('process_cpu_seconds_total'); // default metrics
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('keeps API metric sets separate from worker ones', async () => {
    const reg = new Registry();
    apiMetrics(reg).rejections.inc({ layer: 'ip' });
    const text = await reg.metrics();
    expect(text).toContain('rate_limit_rejections_total{layer="ip"} 1');
    expect(text).not.toContain('judge_jobs_completed_total');
  });
});

describe('zero-initialised series', () => {
  it('exposes known label values at 0 before any increment', async () => {
    const { reconcilerMetrics } = await import('../../src/shared/metrics.js');
    const reg = new Registry();
    reconcilerMetrics(reg);
    apiMetrics(reg);
    const text = await reg.metrics();
    expect(text).toContain('reconciler_requeues_total{reason="added"} 0');
    expect(text).toContain('reconciler_requeues_total{reason="readded"} 0');
    expect(text).toContain('rate_limit_rejections_total{layer="backpressure"} 0');
  });
});
