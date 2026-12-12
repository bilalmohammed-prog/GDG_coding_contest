// The real driver in the real sandbox image (no stack needed, only Docker and the
// `contest-judge` image): CPU-time limits and the ways submitted code might try to
// get around them (ARCHITECTURE.md §3.6 rule 4).
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDriverScript } from '../../src/worker/driver.py.js';
import { buildDockerArgs, classifySandboxRun } from '../../src/worker/judge.js';
import type { SandboxOutcome, SandboxRun } from '../../src/worker/judge.js';

const run = util.promisify(execFile);
const LIMIT_MS = 1500;
const WALL_LIMIT_MS = 6000;
const CONTAINER_TIMEOUT = 30;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'sandbox-test-'));
  await chmod(dir, 0o755); // the sandbox runs as uid 65534
});
afterAll(() => rm(dir, { recursive: true, force: true }));

type TestResult = { ok: boolean; error?: string; output?: unknown; instructions: number };

// Runs `code` (defining f(x)) against tests [{x:1},{x:2}] in the sandbox.
async function sandbox(code: string, testCount = 2): Promise<SandboxOutcome & { results?: TestResult[] }> {
  const name = `t${Math.random().toString(36).slice(2)}`;
  const driverPath = path.join(dir, `${name}.py`);
  const testsPath = path.join(dir, `${name}.json`);
  await writeFile(driverPath, buildDriverScript(code, 'f', { testCpuLimitMs: LIMIT_MS, testWallLimitMs: WALL_LIMIT_MS, testCount }));
  await writeFile(testsPath, JSON.stringify(Array.from({ length: testCount }, (_, i) => ({ x: i + 1 }))));
  const args = buildDockerArgs({ solutionPath: driverPath, testsPath, image: 'contest-judge', containerTimeoutSeconds: CONTAINER_TIMEOUT });

  let r: SandboxRun;
  try {
    const { stdout, stderr } = await run('docker', args);
    r = { ok: true, stdout, stderr };
  } catch (error) {
    r = { ok: false, error: error as Extract<SandboxRun, { ok: false }>['error'] };
  }
  const outcome = classifySandboxRun(r, CONTAINER_TIMEOUT);
  return outcome.kind === 'output' ? { ...outcome, results: JSON.parse(outcome.stdout) as TestResult[] } : outcome;
}

// Burns roughly `seconds` of CPU in pure Python (no syscalls), then returns x*2.
const burn = (seconds: number) => `
import resource as _r
def _cpu():
    u = _r.getrusage(_r.RUSAGE_SELF)
    return u.ru_utime + u.ru_stime
def f(x):
    end = _cpu() + ${seconds}
    while _cpu() < end:
        pass
    return x * 2
`;

describe('sandbox CPU limits', () => {
  it('a fast solution passes and is traced', async () => {
    const r = await sandbox('def f(x):\n    return x * 2\n');
    expect(r.results?.map((t) => t.ok)).toEqual([true, true]);
    expect(r.results?.[0]?.instructions).toBeGreaterThan(0);
  });

  it('an infinite loop is TLE per test, and the run carries on to the next test', async () => {
    const r = await sandbox('def f(x):\n    while x == 1:\n        pass\n    return x * 2\n');
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
    expect(r.results?.[1]).toMatchObject({ ok: true, output: 4 });
  });

  it('sleeping uses no CPU time, so a short sleep is not a TLE', async () => {
    const r = await sandbox('import time\ndef f(x):\n    time.sleep(2)\n    return x * 2\n');
    expect(r.results?.map((t) => t.ok)).toEqual([true, true]);
  });

  it('sleeping past the per-test wall limit (6 s) is TLE, and the run carries on', async () => {
    const r = await sandbox('import time\ndef f(x):\n    if x == 1:\n        time.sleep(60)\n    return x * 2\n');
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
    expect(r.results?.[1]).toMatchObject({ ok: true, output: 4 });
  });

  it('finishing over the limit is TLE even though the timer (1.2x) never fired', async () => {
    // ~1.65 s CPU: above 1.5 s, below the 1.8 s timer. Tracing adds overhead too.
    const r = await sandbox(burn(1.65), 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
  });

  it('swallowing the timeout exception does not help: still TLE', async () => {
    const r = await sandbox(`
def f(x):
    while True:
        try:
            while True:
                pass
        except BaseException:
            pass
`, 1);
    // The handler keeps firing every 0.5 s, the exception keeps being swallowed, and the
    // whole-run RLIMIT_CPU ends it.
    expect(r).toMatchObject({ kind: 'verdict', status: 'TIME_LIMIT_EXCEEDED' });
  });

  it('disarming the timer does not help: the measured CPU time decides', async () => {
    const r = await sandbox(`import signal\n${burn(2.5)}\n_f = f\ndef f(x):\n    signal.setitimer(signal.ITIMER_PROF, 0)\n    signal.signal(signal.SIGPROF, signal.SIG_IGN)\n    return _f(x)\n`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
  });

  it('disarming the timer and looping forever: killed by RLIMIT_CPU, not the wall clock', async () => {
    const started = Date.now();
    const r = await sandbox(`
import signal
signal.signal(signal.SIGPROF, signal.SIG_IGN)
def f(x):
    signal.setitimer(signal.ITIMER_PROF, 0)
    while True:
        pass
`, 1);
    expect(r).toMatchObject({ kind: 'verdict', status: 'TIME_LIMIT_EXCEEDED', error: 'CPU time limit for the whole run exceeded' });
    expect(Date.now() - started).toBeLessThan(CONTAINER_TIMEOUT * 1000);
  });

  it('cannot raise the CPU rlimit', async () => {
    const r = await sandbox(`
import resource
def f(x):
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (10_000, 10_000))
        return 'raised'
    except (ValueError, OSError):
        return x * 2
`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: true, output: 2 });
  });

  it('cannot fork', async () => {
    const r = await sandbox('import os\ndef f(x):\n    pid = os.fork()\n    if pid == 0:\n        os._exit(0)\n    return x * 2\n', 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: expect.stringMatching(/BlockingIOError|Resource temporarily unavailable/) });
  });
});
