// Packs "higher score wins; on equal score, fewer instructions wins" into the one
// number a Redis sorted set compares (ARCHITECTURE.md §3.10):
//
//   rank_value = round(score × 100) × 10^10 − instructions
//
// so `ZADD … GT` keeps the best result per user, whatever order (or how many times)
// events arrive. Redis scores are doubles: the value is exact while it stays below
// 2^53, i.e. instructions < 10^10 and round(score × 100) ≤ 900,719. Out-of-range
// input throws instead of silently rounding into a wrong ranking.

export const INSTRUCTION_SLOT = 10_000_000_000; // 10^10
export const MAX_SCORE_CENTS = Math.floor(Number.MAX_SAFE_INTEGER / INSTRUCTION_SLOT); // 900,719

/** Scores are stored with 2 decimals (numeric(12,2)); 14.3 × 100 = 1430.0000000000002. */
export function scoreCents(score: number): number {
  return Math.round(score * 100);
}

export function rankValue(score: number, instructions: number): number {
  if (!Number.isFinite(score) || score <= 0) {
    throw new RangeError(`rankValue: score must be > 0, got ${score}`);
  }
  if (!Number.isSafeInteger(instructions) || instructions < 0 || instructions >= INSTRUCTION_SLOT) {
    throw new RangeError(`rankValue: instructions must be an integer in [0, 10^10), got ${instructions}`);
  }
  const cents = scoreCents(score);
  if (cents < 1 || cents > MAX_SCORE_CENTS) {
    throw new RangeError(`rankValue: score ${score} out of range (0.01 … ${MAX_SCORE_CENTS / 100})`);
  }
  return cents * INSTRUCTION_SLOT - instructions;
}

/** Inverse of rankValue, for display. */
export function unpackRank(value: number): { score: number; instructions: number } {
  const cents = Math.ceil(value / INSTRUCTION_SLOT);
  return { score: cents / 100, instructions: cents * INSTRUCTION_SLOT - value };
}
