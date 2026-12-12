// The reconciler's decision table (ARCHITECTURE.md §3.9), as a pure function.
import { describe, expect, it } from 'vitest';
import { decide } from '../../src/reconciler/reconciler.js';
import type { JobLookup } from '../../src/reconciler/reconciler.js';

describe('reconciler decide()', () => {
  it('gives up at the attempts cap, whatever the job state', () => {
    for (const job of ['unknown', 'waiting', 'active', 'completed', 'failed'] as JobLookup[]) {
      expect(decide(5, job, 5)).toBe('fail');
      expect(decide(9, job, 5)).toBe('fail');
    }
  });

  it('leaves queued and running jobs alone', () => {
    for (const job of ['waiting', 'delayed', 'prioritized', 'waiting-children', 'active'] as JobLookup[]) {
      expect(decide(1, job, 5)).toBe('skip');
    }
  });

  it('removes and re-adds a finished job that still holds the jobId', () => {
    expect(decide(1, 'completed', 5)).toBe('readd');
    expect(decide(4, 'failed', 5)).toBe('readd');
  });

  it('adds a missing job', () => {
    expect(decide(0, 'unknown', 5)).toBe('add');
  });
});
