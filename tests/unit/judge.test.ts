import { describe, expect, it } from 'vitest';
import type { ProblemModule } from '../../src/problems/types.js';
import { topKFrequentProblem } from '../../src/problems/topKFrequent.js';
import { ALL_PASSED_BONUS, buildDockerArgs, classifySandboxRun, EXIT_MARKER, scoreDriverResults } from '../../src/worker/judge.js';
import type { DriverTestResult, SandboxRun } from '../../src/worker/judge.js';
import { InfraError } from '../../src/worker/errors.js';
import { buildDriverScript, cpuRlimit } from '../../src/worker/driver.py.js';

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
    const r = scoreDriverResults(doubler, [pass(2, 50), pass(4, 100), pass(6, 10)], 1500);
    expect(r).toEqual({ status: 'ACCEPTED', score: 3 + ALL_PASSED_BONUS, instructions: 160, error: '' });
  });

  it('slower than the reference scores reference/actual per test, rounded to 2 dp', () => {
    // 100/200 + 100/300 + 100/400 = 0.5 + 0.3333 + 0.25 = 1.0833 -> +10 -> 11.08
    const r = scoreDriverResults(doubler, [pass(2, 200), pass(4, 300), pass(6, 400)], 1500);
    expect(r.status).toBe('ACCEPTED');
    expect(r.score).toBe(11.08);
    expect(r.instructions).toBe(900);
  });

  it('some pass: WRONG_ANSWER, partial score, no bonus, first failure reported', () => {
    const r = scoreDriverResults(doubler, [pass(2, 100), pass(5, 100), { ok: false, error: 'ZeroDivisionError: x', instructions: 3 }], 1500);
    expect(r).toEqual({ status: 'WRONG_ANSWER', score: 1, instructions: 100, error: 'Wrong answer on test case 2' });
  });

  it('none pass: takes the first failure status, score 0', () => {
    const r = scoreDriverResults(doubler, [
      { ok: false, error: 'TIME_LIMIT_EXCEEDED', instructions: 999 },
      { ok: false, error: 'ValueError: bad', instructions: 1 },
      pass(0, 1),
    ], 1500);
    expect(r.status).toBe('TIME_LIMIT_EXCEEDED');
    expect(r.score).toBe(0);
    expect(r.error).toBe('Time Limit Exceeded on test case 1 (1.5s CPU limit)');
  });

  it('runtime error on the first test', () => {
    const r = scoreDriverResults(doubler, [{ ok: false, error: 'ValueError: bad', instructions: 1 }], 1500);
    expect(r.status).toBe('RUNTIME_ERROR');
    expect(r.error).toBe('Runtime error on test case 1: ValueError: bad');
  });

  it('missing results (driver died) fail only those tests', () => {
    const r = scoreDriverResults(doubler, [pass(2, 100)], 1500);
    expect(r).toMatchObject({ status: 'WRONG_ANSWER', score: 1, error: 'Missing result for test case 2' });
  });

  it('invalid output shape is a wrong answer', () => {
    const r = scoreDriverResults(doubler, [{ ok: true, output: 'two', instructions: 1 }], 1500);
    expect(r.status).toBe('WRONG_ANSWER');
    expect(r.error).toBe('Invalid output on test case 1: not a number');
  });

  it('0 instructions caps at 1 point (ratio is Infinity)', () => {
    const r = scoreDriverResults(doubler, [pass(2, 0), pass(4, 0), pass(6, 0)], 1500);
    expect(r.score).toBe(3 + ALL_PASSED_BONUS);
  });

  it('works with the real top-k-frequent problem', () => {
    const results = topKFrequentProblem.testCases.map((tc): DriverTestResult => ({
      ok: true,
      output: topKFrequentProblem.getExpectedAnswer!(tc),
      instructions: 1,
    }));
    const r = scoreDriverResults(topKFrequentProblem, results, 1500);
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

  it.each(['--network=none', '--user=65534:65534', '--read-only', '--memory=128m', '--pids-limit=20', '--cpus=0.5', '--rm'])(
    'includes %s',
    (flag) => expect(args).toContain(flag),
  );

  it('mounts /tmp as noexec tmpfs', () => {
    const i = args.indexOf('--tmpfs');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toMatch(/^\/tmp:.*\bnoexec\b/);
  });

  it('mounts job files read-only and wraps python in timeout, reporting its exit status', () => {
    expect(args).toContain('/tmp/judge-jobs/job_1/driver.py:/app/driver.py:ro');
    expect(args).toContain('/tmp/judge-jobs/job_1/tests.json:/app/tests.json:ro');
    expect(args.slice(-3)).toEqual(['sh', '-c', `timeout 30s python /app/driver.py; echo "${EXIT_MARKER}$?" >&2`]);
  });

  it('adds --cpuset-cpus only when a cpuset is given (local benchmarks), and validates it', () => {
    const base = { solutionPath: 'a', testsPath: 'b', image: 'i', containerTimeoutSeconds: 30 };
    expect(buildDockerArgs(base).join(' ')).not.toContain('--cpuset-cpus');
    expect(buildDockerArgs({ ...base, cpuset: '' }).join(' ')).not.toContain('--cpuset-cpus');
    expect(buildDockerArgs({ ...base, cpuset: '0,2,4-6' })).toContain('--cpuset-cpus=0,2,4-6');
    expect(() => buildDockerArgs({ ...base, cpuset: '0; rm -rf /' })).toThrow();
  });

  it('rejects a non-integer timeout (it is interpolated into the shell command)', () => {
    expect(() => buildDockerArgs({ solutionPath: 'a', testsPath: 'b', image: 'i', containerTimeoutSeconds: 1.5 })).toThrow();
  });

  it('never adds privileged or host-network flags', () => {
    expect(args.join(' ')).not.toMatch(/--privileged|--network=host|--cap-add/);
  });
});

describe('buildDriverScript', () => {
  const s = buildDriverScript('def f(x):\n    return x', 'f', { testCpuLimitMs: 1500, testWallLimitMs: 6000, testCount: 7 });

  it('embeds the code and entry function', () => {
    expect(s).toContain('def f(x):\n    return x');
    expect(s).toContain('output = f(**test)');
  });

  it('uses a CPU-time timer with a 1.2x grace and judges by measured CPU time', () => {
    expect(s).toContain('signal.setitimer(signal.ITIMER_PROF, 1.7999999999999998, 0.5)'.replace('1.7999999999999998', String(1.5 * 1.2)));
    expect(s).toContain('if __cpu_seconds() - started > 1.5 or');
    expect(s).not.toMatch(/signal\.alarm/);
  });

  it('adds a per-test wall-clock backstop for code that sleeps', () => {
    expect(s).toContain('signal.setitimer(signal.ITIMER_REAL, 6, 0.5)');
    expect(s).toContain('__wall_seconds() - wall_started > 6:');
  });

  it('caps the whole run with RLIMIT_CPU and blocks fork, before the contestant code', () => {
    const { soft, hard } = cpuRlimit({ testCpuLimitMs: 1500, testWallLimitMs: 6000, testCount: 7 });
    expect({ soft, hard }).toEqual({ soft: 14, hard: 16 }); // ceil(7 * 1.5 * 1.2) + 1
    const rlimit = s.indexOf(`resource.setrlimit(resource.RLIMIT_CPU, (${soft}, ${hard}))`);
    const nproc = s.indexOf('resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))');
    const code = s.indexOf('def f(x):');
    expect(rlimit).toBeGreaterThan(-1);
    expect(nproc).toBeGreaterThan(-1);
    expect(rlimit).toBeLessThan(code);
    expect(nproc).toBeLessThan(code);
  });
});

describe('classifySandboxRun: verdict vs. InfraError (CLAUDE.md #6)', () => {
  const ran = (exit: number, stdout = '', stderr = ''): SandboxRun =>
    ({ ok: true, stdout, stderr: `${stderr}${stderr ? '\n' : ''}${EXIT_MARKER}${exit}\n` });
  const threw = (props: Record<string, unknown>): SandboxRun =>
    ({ ok: false, error: Object.assign(new Error('Command failed'), props) });

  it('exit 0: the driver output, to be scored', () => {
    expect(classifySandboxRun(ran(0, '[]'), 30)).toEqual({ kind: 'output', stdout: '[]' });
  });

  it('python exit 1 (e.g. SyntaxError): RUNTIME_ERROR with stderr, marker stripped', () => {
    expect(classifySandboxRun(ran(1, '', 'SyntaxError: invalid syntax'), 30))
      .toEqual({ kind: 'verdict', status: 'RUNTIME_ERROR', error: 'SyntaxError: invalid syntax' });
  });

  it('contestant faking a Docker exit code (125) is still just a verdict', () => {
    expect(classifySandboxRun(ran(125), 30)).toMatchObject({ kind: 'verdict', status: 'RUNTIME_ERROR' });
  });

  it('timeout (124) and whole-run CPU rlimit (152): TLE; SIGKILL (137): RUNTIME_ERROR', () => {
    expect(classifySandboxRun(ran(124), 30)).toMatchObject({ status: 'TIME_LIMIT_EXCEEDED', error: 'Container exceeded 30s overall limit' });
    expect(classifySandboxRun(ran(137), 30)).toMatchObject({ status: 'RUNTIME_ERROR', error: expect.stringMatching(/memory/) });
    expect(classifySandboxRun(ran(152), 30)).toMatchObject({ status: 'TIME_LIMIT_EXCEEDED', error: expect.stringMatching(/CPU time limit/) });
  });

  it('output over the buffer limit: a verdict, not a retry', () => {
    expect(classifySandboxRun(threw({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 30))
      .toMatchObject({ kind: 'verdict', status: 'RUNTIME_ERROR', error: 'Output limit exceeded' });
  });

  it.each([
    ['daemon unreachable', { code: 1, stderr: 'failed to connect to the docker API' }],
    ['docker run failed (image missing)', { code: 125, stderr: 'Unable to find image' }],
    ['sandbox shell missing', { code: 127 }],
    ['docker CLI not installed', { code: 'ENOENT' }],
    ['docker CLI killed', { code: null, signal: 'SIGKILL' }],
  ])('%s: InfraError', (_name, props) => {
    expect(() => classifySandboxRun(threw(props), 30)).toThrow(InfraError);
  });

  it('no exit marker (sandbox died before reporting): InfraError', () => {
    expect(() => classifySandboxRun({ ok: true, stdout: '', stderr: 'oops' }, 30)).toThrow(InfraError);
  });
});
