// scripts/verify.ts output (DEMO.md Part D): ✔/✘ per check, the ℹ line, the verdict.
import { describe, expect, it } from 'vitest';
import { formatReport, groupLag } from '../../scripts/verify.js';
import type { Check } from '../../scripts/verify.js';

const ok = (name: string): Check => ({ name, note: '0 wrong', failures: 0, detail: [] });

describe('formatReport', () => {
  it('prints one ✔ line per check and PASS', () => {
    const out = formatReport([ok('a'), ok('longer check')], { retried: 31, maxAttempts: 3, duplicateResults: 0 }, '2026-12-13T10:00:00Z');
    expect(out.split('\n')).toEqual([
      'verify (submissions since 2026-12-13T10:00:00Z)',
      '✔ a             (0 wrong)',
      '✔ longer check  (0 wrong)',
      'ℹ 31 submissions were retried or taken over (max 3 claims) — 0 duplicate results',
      'PASS: all checks hold',
    ]);
  });

  it('marks a failed check with ✘, lists its details, and says FAIL', () => {
    const bad: Check = { name: 'b', note: '1 lost', failures: 1, detail: ['id-1 RUNNING attempts=2'] };
    const out = formatReport([ok('a'), bad], { retried: 0, maxAttempts: null, duplicateResults: 0 });
    expect(out).toContain('✘ b  (1 lost)\n    id-1 RUNNING attempts=2');
    expect(out).toContain('ℹ 0 submissions were retried or taken over — 0 duplicate results');
    expect(out.endsWith('FAIL: 1 check(s) failed')).toBe(true);
  });
});

describe('groupLag', () => {
  const ends = [
    { partition: 0, high: '100', low: '0' },
    { partition: 1, high: '50', low: '10' },
  ];
  it('is 0 when every partition is committed to its end', () => {
    expect(groupLag(ends, [{ partition: 0, offset: '100' }, { partition: 1, offset: '50' }])).toBe(0);
  });
  it('sums what each partition is behind', () => {
    expect(groupLag(ends, [{ partition: 0, offset: '51' }, { partition: 1, offset: '48' }])).toBe(51);
  });
  it('counts an uncommitted partition (-1 or missing) from its low offset', () => {
    expect(groupLag(ends, [{ partition: 0, offset: '-1' }])).toBe(140);
  });
  it('a commit below the retention low offset counts from low', () => {
    expect(groupLag(ends, [{ partition: 0, offset: '100' }, { partition: 1, offset: '5' }])).toBe(40);
  });
});
