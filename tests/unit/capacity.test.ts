import { describe, expect, it } from 'vitest';
import { checkCapacity, physicalCoresFromCpuinfo, rankWorkerPods, waitForCapacity } from '../../src/worker/capacity.js';
import type { PodRank, WorkerPod } from '../../src/worker/capacity.js';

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

const pod = (name: string, createdAt: string, extra: Partial<WorkerPod> = {}): WorkerPod =>
  ({ name, createdAt, terminating: false, phase: 'Running', ...extra });

describe('rankWorkerPods (Kubernetes)', () => {
  const t = (s: number) => `2026-12-13T10:00:${String(s).padStart(2, '0')}Z`;

  it('ranks by creation time: the oldest pods always fit', () => {
    const pods = [pod('c', t(3)), pod('a', t(1)), pod('b', t(2))];
    expect(rankWorkerPods(pods, 'c')).toEqual({ workers: 3, rank: 3, draining: 0 });
    expect(rankWorkerPods(pods, 'a').rank).toBe(1);
  });

  it('counts a draining pod, ranked first: its replacement waits behind it', () => {
    // Rolling update, 4 workers x 2 on 8 cores: pod a is draining, a2 replaces it.
    const pods = [pod('a', t(1), { terminating: true }), pod('b', t(2)), pod('c', t(3)), pod('d', t(4)), pod('a2', t(9))];
    const r = rankWorkerPods(pods, 'a2');
    expect(r).toEqual({ workers: 5, rank: 5, draining: 1 });
    expect(checkCapacity({ ...r, concurrency: 2, cores: 8, allowOversubscription: false }).ok).toBe(false);
    // Once the drain ends, a2 fits.
    const after = rankWorkerPods(pods.filter((p) => p.name !== 'a'), 'a2');
    expect(checkCapacity({ ...after, concurrency: 2, cores: 8, allowOversubscription: false }).ok).toBe(true);
  });

  it('ignores finished pods', () => {
    const pods = [pod('old', t(0), { phase: 'Failed' }), pod('done', t(0), { phase: 'Succeeded' }), pod('me', t(5))];
    expect(rankWorkerPods(pods, 'me')).toEqual({ workers: 1, rank: 1, draining: 0 });
  });

  it('a pod the API does not list yet counts last', () => {
    expect(rankWorkerPods([pod('a', t(1)), pod('b', t(2))], 'new').rank).toBe(3);
  });
});

describe('waitForCapacity (Kubernetes)', () => {
  const fits = (r: PodRank) => checkCapacity({ ...r, concurrency: 2, cores: 8, allowOversubscription: false });
  const make = (ranks: PodRank[]) => {
    let clock = 0;
    let i = 0;
    const waits: number[] = [];
    return {
      waits,
      deps: {
        count: async () => ranks[Math.min(i++, ranks.length - 1)]!,
        check: fits,
        sleep: async (ms: number) => { clock += ms; },
        now: () => clock,
        onWait: (r: PodRank) => { waits.push(r.draining); },
      },
    };
  };
  const opts = { maxWaitMs: 10_000, pollMs: 2_000 };

  it('waits while a pod drains, then starts', async () => {
    const { deps, waits } = make([
      { workers: 5, rank: 5, draining: 1 },
      { workers: 5, rank: 5, draining: 1 },
      { workers: 4, rank: 4, draining: 0 },
    ]);
    const { result } = await waitForCapacity(deps, opts);
    expect(result.ok).toBe(true);
    expect(waits).toEqual([1, 1]);
  });

  it('refuses at once when over capacity with nothing draining', async () => {
    const { deps, waits } = make([{ workers: 5, rank: 5, draining: 0 }]);
    const { result } = await waitForCapacity(deps, opts);
    expect(result.ok).toBe(false);
    expect(waits).toEqual([]);
  });

  it('gives up after the longest possible drain', async () => {
    const { deps, waits } = make([{ workers: 5, rank: 5, draining: 1 }]);
    const { result } = await waitForCapacity(deps, opts);
    expect(result.ok).toBe(false);
    expect(waits.length).toBe(5); // 0, 2, 4, 6, 8 s; at 10 s the deadline is reached
  });
});
