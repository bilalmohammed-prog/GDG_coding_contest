import { describe, expect, it } from 'vitest';
import { answersMatch, getExpectedAnswer, validateOutput } from '../../src/problems/topKFrequent.js';

describe('validateOutput', () => {
  it('accepts an array of distinct integers', () => {
    expect(validateOutput([1, 2, -3])).toEqual([1, 2, -3]);
  });

  it.each([
    ['not an array', 'abc'],
    ['floats', [1.5]],
    ['strings', ['1']],
    ['NaN', [Number.NaN]],
    ['duplicates', [1, 1]],
  ])('rejects %s', (_label, output) => {
    expect(() => validateOutput(output)).toThrow();
  });
});

describe('answersMatch', () => {
  it('accepts the unique answer in any order', () => {
    expect(answersMatch([1, 2], [1, 1, 1, 2, 2, 3], 2)).toBe(true);
    expect(answersMatch([2, 1], [1, 1, 1, 2, 2, 3], 2)).toBe(true);
  });

  it('rejects an element that is not in the top k at all', () => {
    expect(answersMatch([2, 3], [1, 1, 1, 2, 2, 3], 2)).toBe(false);
  });

  // KNOWN BUG (pre-existing, kept unchanged in Phase 0): answersMatch never
  // checks that each returned element's frequency is >= the k-th frequency,
  // so [1, 3] passes even though 3 (freq 1) is below 2 (freq 2).
  // `it.fails` flips to a failure once the bug is fixed; then make it `it`.
  it.fails('rejects a below-threshold element alongside the top one', () => {
    expect(answersMatch([1, 3], [1, 1, 1, 2, 2, 3], 2)).toBe(false);
  });

  it('rejects the wrong length', () => {
    expect(answersMatch([1], [1, 1, 1, 2, 2, 3], 2)).toBe(false);
    expect(answersMatch([1, 2, 3], [1, 1, 1, 2, 2, 3], 2)).toBe(false);
  });

  it('rejects values that are not in nums', () => {
    expect(answersMatch([1, 99], [1, 1, 1, 2, 2, 3], 2)).toBe(false);
  });

  it('accepts any valid tie-break at the k-th frequency', () => {
    // 1 is most frequent; 2, 3 and 4 tie for second.
    const nums = [1, 1, 1, 2, 2, 3, 3, 4, 4];
    expect(answersMatch([1, 2], nums, 2)).toBe(true);
    expect(answersMatch([1, 3], nums, 2)).toBe(true);
    expect(answersMatch([1, 4], nums, 2)).toBe(true);
    // ...but must still include the strictly-more-frequent element.
    expect(answersMatch([2, 3], nums, 2)).toBe(false);
  });

  it('getExpectedAnswer always satisfies answersMatch', () => {
    const nums = [4, 4, 4, 5, 5, 6, 6, 6, 6, 7, 7, 8];
    expect(answersMatch(getExpectedAnswer(nums, 2), nums, 2)).toBe(true);
  });
});
