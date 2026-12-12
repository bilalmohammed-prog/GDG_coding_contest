import { describe, expect, it } from 'vitest';
import { INSTRUCTION_SLOT, MAX_SCORE_CENTS, rankValue, unpackRank } from '../../src/leaderboard/rank.js';

// The ordering the submissions table's max-merge uses (commit_result):
// higher score wins; on equal score, fewer instructions wins.
function better(a: [number, number], b: [number, number]): boolean {
  return a[0] > b[0] || (a[0] === b[0] && a[1] < b[1]);
}

describe('rankValue ordering', () => {
  it('a higher score always ranks higher, even with far more instructions', () => {
    expect(rankValue(10.01, INSTRUCTION_SLOT - 1)).toBeGreaterThan(rankValue(10, 0));
  });

  it('on equal score, fewer instructions ranks higher (the tie-break plain ZADD GT score misses)', () => {
    expect(rankValue(14.3, 81_233)).toBeGreaterThan(rankValue(14.3, 81_234));
  });

  it('equal score and instructions give equal values', () => {
    expect(rankValue(7.5, 1000)).toBe(rankValue(7.5, 1000));
  });

  it('agrees with the max-merge rule on random pairs', () => {
    let seed = 42;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 10_000; i++) {
      // Few distinct scores, so ties on score are common.
      const a: [number, number] = [Math.ceil(rand() * 20) / 4, Math.floor(rand() * 1e6)];
      const b: [number, number] = [Math.ceil(rand() * 20) / 4, Math.floor(rand() * 1e6)];
      expect(rankValue(...a) > rankValue(...b)).toBe(better(a, b));
    }
  });
});

describe('rankValue precision', () => {
  it('handles scores that are not exact in binary (14.3 × 100 = 1430.0000000000002)', () => {
    expect(rankValue(14.3, 0)).toBe(1430 * INSTRUCTION_SLOT);
    expect(rankValue(0.29, 5)).toBe(29 * INSTRUCTION_SLOT - 5);
  });

  it('stays exact at the limits (largest value below 2^53)', () => {
    const top = rankValue(MAX_SCORE_CENTS / 100, 0);
    expect(Number.isSafeInteger(top)).toBe(true);
    // Neighbours at the top are still distinct doubles.
    expect(rankValue(MAX_SCORE_CENTS / 100, 1)).toBe(top - 1);
  });

  it('round-trips through unpackRank, including 0 and the largest instruction count', () => {
    for (const [score, instr] of [[14.3, 81_234], [0.01, 0], [1, INSTRUCTION_SLOT - 1], [MAX_SCORE_CENTS / 100, 7]] as const) {
      expect(unpackRank(rankValue(score, instr))).toEqual({ score, instructions: instr });
    }
  });

  it('rejects instructions >= 10^10 (would spill into the score digits)', () => {
    expect(() => rankValue(1, INSTRUCTION_SLOT)).toThrow(RangeError);
  });

  it('rejects scores above the exact range, zero and negative scores', () => {
    expect(() => rankValue((MAX_SCORE_CENTS + 1) / 100, 0)).toThrow(RangeError);
    expect(() => rankValue(0, 10)).toThrow(RangeError);
    expect(() => rankValue(-1, 10)).toThrow(RangeError);
  });

  it('rejects non-integer or negative instruction counts', () => {
    expect(() => rankValue(1, 1.5)).toThrow(RangeError);
    expect(() => rankValue(1, -1)).toThrow(RangeError);
    expect(() => rankValue(Number.NaN, 1)).toThrow(RangeError);
  });
});
