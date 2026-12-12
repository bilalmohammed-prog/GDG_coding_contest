import { describe, expect, it } from 'vitest';
import { checkCapacity, physicalCoresFromCpuinfo } from '../../src/worker/capacity.js';

// Two hardware threads per core: processors 0/1 share core 0, 2/3 share core 1.
const hyperThreaded = [0, 1, 2, 3].map((p) => `processor\t: ${p}\nphysical id\t: 0\ncore id\t\t: ${Math.floor(p / 2)}\n`).join('\n');

describe('physicalCoresFromCpuinfo', () => {
  it('counts physical cores, not hardware threads', () => {
    expect(physicalCoresFromCpuinfo(hyperThreaded)).toBe(2);
  });

  it('counts the same core id on two sockets twice', () => {
    const twoSockets = [0, 1].map((s) => `processor\t: ${s}\nphysical id\t: ${s}\ncore id\t\t: 0\n`).join('\n');
    expect(physicalCoresFromCpuinfo(twoSockets)).toBe(2);
  });

  it('returns null without core ids', () => {
    expect(physicalCoresFromCpuinfo('processor\t: 0\nBogoMIPS\t: 50.00\n')).toBeNull();
  });

  it('matches this machine when it is Linux with core ids', async () => {
    const { readFile } = await import('node:fs/promises');
    const text = await readFile('/proc/cpuinfo', 'utf8').catch(() => '');
    const cores = physicalCoresFromCpuinfo(text);
    if (cores !== null) expect(cores).toBeGreaterThan(0);
  });
});

describe('checkCapacity', () => {
  const opts = { cores: 8, allowOversubscription: false };

  it('passes up to one sandbox per physical core', () => {
    expect(checkCapacity({ ...opts, workers: 2, rank: 2, concurrency: 4 }).ok).toBe(true);
    expect(checkCapacity({ ...opts, workers: 4, rank: 4, concurrency: 2 }).ok).toBe(true);
  });

  it('over capacity, only the workers beyond it refuse: the first ones keep running', () => {
    const ranks = [1, 2, 3].map((rank) => checkCapacity({ ...opts, workers: 3, rank, concurrency: 4 }).ok);
    expect(ranks).toEqual([true, true, false]);
  });

  it('suggests what fits', () => {
    const r = checkCapacity({ ...opts, workers: 3, rank: 3, concurrency: 3 });
    expect(r.ok).toBe(false);
    expect(r.sandboxes).toBe(9);
    expect(r.message).toMatch(/2 worker\(s\) fit/);
    expect(r.message).toMatch(/WORKER_CONCURRENCY to 2/);
  });

  it('the pre-guard default (1 worker x 10) does not fit 8 cores', () => {
    expect(checkCapacity({ ...opts, workers: 1, rank: 1, concurrency: 10 }).ok).toBe(false);
  });

  it('ALLOW_CPU_OVERSUBSCRIPTION lets it start, with a warning', () => {
    const r = checkCapacity({ workers: 4, rank: 4, concurrency: 10, cores: 8, allowOversubscription: true });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/OVERSUBSCRIBED/);
  });
});
