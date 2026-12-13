import { describe, expect, it } from 'vitest';
import { PROBLEM_REGISTRY, SUPPORTED_LANGUAGES } from '../../src/problems/index.js';
import { InfraError, VersionSkew } from '../../src/worker/errors.js';
import { checkJudgeable } from '../../src/worker/precheck.js';

// A newer API accepted something this (older) worker doesn't know: version skew
// (ARCHITECTURE.md §4.3). It must be retried, never committed as a verdict.
describe('checkJudgeable', () => {
  it('returns the problem for a known problem and language', () => {
    const problem = checkJudgeable({ problem_id: 'top-k-frequent', language: 'python' }, PROBLEM_REGISTRY, SUPPORTED_LANGUAGES);
    expect(problem.id).toBe('top-k-frequent');
  });

  it('an unknown problem is version skew, an InfraError (retried), not a verdict', () => {
    const run = () => checkJudgeable({ problem_id: 'two-sum', language: 'python' }, PROBLEM_REGISTRY, SUPPORTED_LANGUAGES);
    expect(run).toThrow(VersionSkew);
    expect(run).toThrow(InfraError);
    expect(run).toThrow(/two-sum/);
  });

  it('an unknown language is version skew too', () => {
    const run = () => checkJudgeable({ problem_id: 'top-k-frequent', language: 'rust' }, PROBLEM_REGISTRY, SUPPORTED_LANGUAGES);
    expect(run).toThrow(VersionSkew);
  });

  it('the error name labels the infra-error metric', () => {
    try {
      checkJudgeable({ problem_id: 'nope', language: 'python' }, PROBLEM_REGISTRY, SUPPORTED_LANGUAGES);
    } catch (err) {
      expect((err as Error).name).toBe('VersionSkew');
    }
    expect.assertions(1);
  });
});
