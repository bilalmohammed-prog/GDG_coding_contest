import { describe, expect, it } from 'vitest';
import type { ProblemModule } from '../../src/problems/types.js';
import { topKFrequentProblem } from '../../src/problems/topKFrequent.js';
import { ALL_PASSED_BONUS, buildDockerArgs, scoreDriverResults } from '../../src/worker/judge.js';
import type { DriverTestResult } from '../../src/worker/judge.js';
import { buildDriverScript } from '../../src/worker/driver.py.js';

// A tiny problem so scores are easy to compute by hand:
// reference = 100 instructions, answer = double the input.
const doubler: ProblemModule<{ x: number }, number> = {
  id: 'doubler',
  entryFunctionName: 'f',
  testCases: [{ x: 1 }, { x: 2 }, { x: 3 }],
  scoringReferenceInstructions: 100,
  validateOutput: (o) => {
    if (typeof o !== 'number') throw new Error('not a number');
    return o;
  },
  answersMatch: (actual, tc) => actual === tc.x * 2,
};

const pass = (output: number, instructions: number): DriverTestResult => ({ ok: true, output, instructions });

describe('scoreDriverResults', () => {
  it('all pass at or under the reference: 1 point each + bonus', () => {
    const r = scoreDriverResults(doubler, [pass(2, 50), pass(4, 100), pass(6, 10)], 3);
    expect(r).toEqual({ status: 'ACCEPTED', score: 3 + ALL_PASSED_BONUS, instructions: 160, error: '' });
  });

  it('slower than the reference scores reference/actual per test, rounded to 2 dp', () => {
    // 100/200 + 100/300 + 100/400 = 0.5 + 0.3333 + 0.25 = 1.0833 -> +10 -> 11.08
    const r = scoreDriverResults(doubler, [pass(2, 200), pass(4, 300), pass(6, 400)], 3);
    expect(r.status).toBe('ACCEPTED');
    expect(r.score).toBe(11.08);
    expect(r.instructions).toBe(900);
  });

  it('some pass: WRONG_ANSWER, partial score, no bonus, first failure reported', () => {
    const r = scoreDriverResults(doubler, [pass(2, 100), pass(5, 100), { ok: false, error: 'ZeroDivisionError: x', instructions: 3 }], 3);
    expect(r).toEqual({ status: 'WRONG_ANSWER', score: 1, instructions: 100, error: 'Wrong answer on test case 2' });
  });

  it('none pass: takes the first failure status, score 0', () => {
    const r = scoreDriverResults(doubler, [
      { ok: false, error: 'TIME_LIMIT_EXCEEDED', instructions: 999 },
      { ok: false, error: 'ValueError: bad', instructions: 1 },
      pass(0, 1),
    ], 3);
    expect(r.status).toBe('TIME_LIMIT_EXCEEDED');
    expect(r.score).toBe(0);
    expect(r.error).toBe('Time Limit Exceeded on test case 1 (3.0s limit reached)');
  });

  it('runtime error on the first test', () => {
    const r = scoreDriverResults(doubler, [{ ok: false, error: 'ValueError: bad', instructions: 1 }], 3);
    expect(r.status).toBe('RUNTIME_ERROR');
    expect(r.error).toBe('Runtime error on test case 1: ValueError: bad');
  });

  it('missing results (driver died) fail only those tests', () => {
    const r = scoreDriverResults(doubler, [pass(2, 100)], 3);
    expect(r).toMatchObject({ status: 'WRONG_ANSWER', score: 1, error: 'Missing result for test case 2' });
  });

  it('invalid output shape is a wrong answer', () => {
    const r = scoreDriverResults(doubler, [{ ok: true, output: 'two', instructions: 1 }], 3);
    expect(r.status).toBe('WRONG_ANSWER');
    expect(r.error).toBe('Invalid output on test case 1: not a number');
  });

  it('0 instructions caps at 1 point (ratio is Infinity)', () => {
    const r = scoreDriverResults(doubler, [pass(2, 0), pass(4, 0), pass(6, 0)], 3);
    expect(r.score).toBe(3 + ALL_PASSED_BONUS);
  });

  it('works with the real top-k-frequent problem', () => {
    const results = topKFrequentProblem.testCases.map((tc): DriverTestResult => ({
      ok: true,
      output: topKFrequentProblem.getExpectedAnswer!(tc),
      instructions: 1,
    }));
    const r = scoreDriverResults(topKFrequentProblem, results, 3);
    expect(r.status).toBe('ACCEPTED');
    expect(r.score).toBe(topKFrequentProblem.testCases.length + ALL_PASSED_BONUS);
  });
});

describe('buildDockerArgs (sandbox invariant, CLAUDE.md #7)', () => {
  const args = buildDockerArgs({
    solutionPath: '/tmp/judge-jobs/job_1/driver.py',
    testsPath: '/tmp/judge-jobs/job_1/tests.json',
    image: 'contest-judge',
    containerTimeoutSeconds: 30,
  });

  it.each(['--network=none', '--read-only', '--memory=128m', '--pids-limit=20', '--cpus=0.5', '--rm'])(
    'includes %s',
    (flag) => expect(args).toContain(flag),
  );

  it('mounts /tmp as noexec tmpfs', () => {
    const i = args.indexOf('--tmpfs');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toMatch(/^\/tmp:.*\bnoexec\b/);
  });

  it('mounts job files read-only and wraps python in timeout', () => {
    expect(args).toContain('/tmp/judge-jobs/job_1/driver.py:/app/driver.py:ro');
    expect(args).toContain('/tmp/judge-jobs/job_1/tests.json:/app/tests.json:ro');
    expect(args.slice(-4)).toEqual(['timeout', '30s', 'python', '/app/driver.py']);
  });

  it('never adds privileged or host-network flags', () => {
    expect(args.join(' ')).not.toMatch(/--privileged|--network=host|--cap-add/);
  });
});

describe('buildDriverScript', () => {
  it('embeds the code, entry function and per-test alarm', () => {
    const s = buildDriverScript('def f(x):\n    return x', 'f', 3);
    expect(s).toContain('def f(x):\n    return x');
    expect(s).toContain('output = f(**test)');
    expect(s).toContain('signal.alarm(3)');
  });
});
