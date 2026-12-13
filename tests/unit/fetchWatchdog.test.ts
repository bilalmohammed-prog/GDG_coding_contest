import { describe, expect, it } from 'vitest';
import { FetchWatchdog } from '../../src/worker/fetchWatchdog.js';

const STALL = 30_000;

describe('FetchWatchdog', () => {
  it('trips when jobs wait, a slot is free and nothing started for the stall window', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    expect(w.check(80, 1_000)).toBe('ok');
    expect(w.check(80, 30_000)).toBe('ok'); // condition only seen since t=1s
    expect(w.check(80, 31_000)).toBe('stalled');
  });

  it('never trips while the queue is empty (an idle worker is healthy)', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    for (let t = 0; t <= 600_000; t += 5_000) expect(w.check(0, t)).toBe('ok');
  });

  it('never trips while every slot is busy, however long the jobs take', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    w.jobStarted(0);
    w.jobStarted(0);
    for (let t = 0; t <= 600_000; t += 5_000) expect(w.check(50, t)).toBe('ok');
  });

  it('a job start resets the window (a slow but working worker is healthy)', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    expect(w.check(10, 0)).toBe('ok');
    w.jobStarted(20_000);
    w.jobEnded();
    expect(w.check(10, 45_000)).toBe('ok'); // starved again, seen from 45 s
    expect(w.check(10, 70_000)).toBe('ok');
    expect(w.check(10, 75_000)).toBe('stalled');
  });

  it('the condition must hold continuously: an empty queue in between resets it', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    expect(w.check(5, 0)).toBe('ok');
    expect(w.check(0, 20_000)).toBe('ok');
    expect(w.check(5, 25_000)).toBe('ok');
    expect(w.check(5, 50_000)).toBe('ok');
    expect(w.check(5, 55_000)).toBe('stalled');
  });

  it('skips ticks where Redis cannot be read (an outage is not this worker\'s fault)', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    expect(w.check(5, 0)).toBe('ok');
    expect(w.check(null, 40_000)).toBe('ok');
  });

  it('with one slot busy and one free, a stuck fetch loop still trips', () => {
    const w = new FetchWatchdog(STALL, 2, 0);
    w.jobStarted(0);
    expect(w.check(20, 5_000)).toBe('ok');
    expect(w.check(20, 35_000)).toBe('stalled');
  });
});
