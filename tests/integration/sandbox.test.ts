// The real driver in the real sandbox image (no stack needed, only Docker and the
// `contest-judge` image): CPU-time limits and the ways submitted code might try to
// get around them (ARCHITECTURE.md §3.6 rule 4), and the out-of-process measurement
// (Phase 6, src/worker/driver.py.ts): what a test process can't reach or forge.
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { buildChildScript, buildParentScript } from '../../src/worker/driver.py.js';
import { buildDockerArgs, classifySandboxRun, parseDriverOutput } from '../../src/worker/judge.js';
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
  const driverPath = path.join(dir, `${name}-driver.py`);
  const childPath = path.join(dir, `${name}-child.py`);
  const solutionPath = path.join(dir, `${name}-solution.py`);
  await writeFile(driverPath, buildParentScript({ testCpuLimitMs: LIMIT_MS, testWallLimitMs: WALL_LIMIT_MS }));
  await writeFile(childPath, buildChildScript('f'));
  await writeFile(solutionPath, code);
  const args = buildDockerArgs({ driverPath, childPath, solutionPath, image: 'contest-judge', containerTimeoutSeconds: CONTAINER_TIMEOUT });
  const nonce = randomBytes(16).toString('hex');
  const input = JSON.stringify({ nonce, tests: Array.from({ length: testCount }, (_, i) => ({ x: i + 1 })) });

  let r: SandboxRun;
  try {
    const pending = run('docker', args);
    pending.child.stdin?.on('error', () => undefined);
    pending.child.stdin?.end(input);
    const { stdout, stderr } = await pending;
    r = { ok: true, stdout, stderr };
  } catch (error) {
    r = { ok: false, error: error as Extract<SandboxRun, { ok: false }>['error'] };
  }
  const outcome = classifySandboxRun(r, CONTAINER_TIMEOUT);
  if (outcome.kind !== 'output') return outcome;
  const results = parseDriverOutput(outcome.stdout, nonce);
  if (!results) throw new Error(`malformed driver output: ${outcome.stdout.slice(0, 300)}`);
  return { ...outcome, results: results as TestResult[] };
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

  it('finishing over the limit is TLE even though the rlimit (2 s) never fired', async () => {
    // ~1.65 s CPU: above 1.5 s, below the 2 s soft RLIMIT_CPU. Tracing adds overhead too.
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
    // Nothing is raised inside the test process any more: the kernel's per-test
    // RLIMIT_CPU ends it (SIGXCPU, then SIGKILL), and the parent records a TLE.
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
  });

  it('disarming the timer does not help: the measured CPU time decides', async () => {
    const r = await sandbox(`import signal\n${burn(2.5)}\n_f = f\ndef f(x):\n    signal.setitimer(signal.ITIMER_PROF, 0)\n    signal.signal(signal.SIGPROF, signal.SIG_IGN)\n    return _f(x)\n`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
  });

  it('ignoring SIGXCPU and looping forever: killed by the hard RLIMIT_CPU, not the wall clock', async () => {
    const started = Date.now();
    const r = await sandbox(`
import signal
signal.signal(signal.SIGXCPU, signal.SIG_IGN)
def f(x):
    while True:
        pass
`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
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
    expect(r.results?.[0]).toMatchObject({ ok: false, error: expect.stringMatching(/BlockingIOError|Resource temporarily unavailable|blocked by the judge: os.fork/) });
  });
});

// Out-of-process measurement (Phase 6): each attack below worked against the previous
// in-process driver. The parent measures and limits from outside; the child is
// hardened (harder to forge the opcode count, not tamper-proof: ARCHITECTURE.md §4.7).
describe('out-of-process measurement: what a test process cannot do', () => {
  const blocked = (what: string) => ({ ok: false, error: expect.stringContaining(`blocked by the judge: ${what}`) });

  it('turn off the opcode counter', async () => {
    const r = await sandbox('import sys\ndef f(x):\n    sys.settrace(None)\n    return x * 2\n', 1);
    expect(r.results?.[0]).toMatchObject(blocked('sys.settrace'));
  });

  it('reach the bootstrap frame (its counter and token) through a traceback or a generator', async () => {
    const tb = await sandbox('def f(x):\n    try:\n        raise ValueError\n    except ValueError as e:\n        return str(e.__traceback__.tb_frame.f_back)\n', 1);
    expect(tb.results?.[0]).toMatchObject(blocked('tb_frame'));
    const gen = await sandbox('def g():\n    yield 1\ndef f(x):\n    return str(g().gi_frame)\n', 1);
    expect(gen.results?.[0]).toMatchObject(blocked('gi_frame'));
  });

  it('rewrite the tracer (reachable through sys.gettrace) or find the hook through __main__', async () => {
    const tracer = await sandbox('import sys\ndef f(x):\n    sys.gettrace().__defaults__ = (lambda: 0, None)\n    return x * 2\n', 1);
    expect(tracer.results?.[0]).toMatchObject(blocked('setting __defaults__'));
    const main = await sandbox("import __main__\ndef f(x):\n    return [n for n in dir(__main__) if 'hook' in n]\n", 1);
    expect(main.results?.[0]).toMatchObject({ ok: true, output: [] });
  });

  it('reach the bootstrap frame through sys._getframe; the standard library still works without it', async () => {
    const direct = await sandbox('import sys\ndef f(x):\n    return str(sys._getframe(1).f_locals)\n', 1);
    expect(direct.results?.[0]).toMatchObject({ ok: false, error: 'ValueError: blocked by the judge: sys._getframe' });
    // namedtuple, enum and typing ask _getframe for the caller's module and fall back on ValueError.
    const stdlib = await sandbox(`
import collections, enum, typing, socket
P = collections.namedtuple('P', 'a b')
Color = enum.Enum('Color', 'RED GREEN')
class Q(typing.NamedTuple):
    a: int
def f(x):
    return [P(x, 2).a, Color.RED.value, Q(x).a, socket.AF_INET.value]
`, 1);
    expect(stdlib.results?.[0]).toMatchObject({ ok: true, output: [1, 1, 1, 2] });
  });

  it('fake its CPU time: the parent measures it from the kernel', async () => {
    const r = await sandbox(`
import resource, time
_real = time.process_time
resource.getrusage = lambda *a: resource.struct_rusage((0.0,) * 16)
time.monotonic = lambda: 0.0
def f(x):
    end = _real() + 2.5
    while _real() < end:
        pass
    return x * 2
`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'TIME_LIMIT_EXCEEDED' });
  });

  it('print a fake result: test processes have no stdout', async () => {
    const fake = JSON.stringify({ nonce: 'guess', results: [{ ok: true, output: 99, instructions: 1 }] });
    const r = await sandbox(`import os\ndef f(x):\n    print('${fake}')\n    os.write(1, b'${fake}\\n')\n    return x * 2\n`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: true, output: 2 });
  });

  it('forge its own result on the result pipe: no token, rejected', async () => {
    const r = await sandbox(`
import json, os, sys
def f(x):
    fd = int(sys.argv[1])
    os.write(fd, (json.dumps({"token": "guess", "ok": True, "output": x * 2, "instructions": 1}) + "\\n").encode())
    os._exit(0)
`, 1);
    expect(r.results?.[0]).toMatchObject({ ok: false, error: 'No valid result from the test process' });
  });

  it('write to the container stdout through /proc, or signal the parent', async () => {
    const proc = await sandbox("def f(x):\n    open('/proc/1/fd/1', 'w').write('forged')\n    return x\n", 1);
    expect(proc.results?.[0]).toMatchObject(blocked('open /proc/1/fd/1'));
    const devfd = await sandbox("def f(x):\n    open('/dev/fd/1', 'w').write('forged')\n    return x\n", 1);
    expect(devfd.results?.[0]).toMatchObject(blocked('open /dev/fd/1'));
    const kill = await sandbox('import os\ndef f(x):\n    os.kill(os.getppid(), 9)\n    return x\n', 1);
    expect(kill.results?.[0]).toMatchObject(blocked('os.kill'));
  });

  it('reach its own memory: ctypes, /proc/self/mem, a symlink to it', async () => {
    const ct = await sandbox('import ctypes\ndef f(x):\n    return x\n', 1);
    expect(ct.results?.[0]).toMatchObject(blocked('import ctypes'));
    const mem = await sandbox("def f(x):\n    open('/proc/self/mem', 'rb')\n    return x\n", 1);
    expect(mem.results?.[0]).toMatchObject(blocked('open /proc/self/mem'));
    const link = await sandbox("import os\ndef f(x):\n    os.symlink('/proc/self/mem', '/tmp/m')\n    return x\n", 1);
    expect(link.results?.[0]).toMatchObject(blocked('os.symlink'));
  });

  it('run another program instead (exec keeps the process, so the fork limit does not stop it)', async () => {
    const r = await sandbox("import os, sys\ndef f(x):\n    os.execv(sys.executable, [sys.executable, '-c', 'pass'])\n", 1);
    expect(r.results?.[0]).toMatchObject(blocked('os.exec'));
  });

  it('carry state to the next test through files, shared memory or module globals', async () => {
    const r = await sandbox(`
import os
SEEN = []
def f(x):
    if x == 1:
        SEEN.append(1)
        open('/tmp/cache', 'w').write('1')
        open('/dev/shm/cache', 'w').write('1')
        os.mkdir('/tmp/locked')
        open('/tmp/locked/a', 'w').write('1')
        os.chmod('/tmp/locked', 0o000)
        return x * 2
    leaked = [p for p in ('/tmp/cache', '/dev/shm/cache', '/tmp/locked') if os.path.exists(p)]
    return leaked or SEEN or x * 2
`, 2);
    expect(r.results).toMatchObject([{ ok: true, output: 2 }, { ok: true, output: 4 }]);
  });

  it('see other tests: no tests file, nothing left on stdin, only its own arguments', async () => {
    const r = await sandbox("import os, sys\ndef f(x):\n    return [os.path.exists('/app/tests.json'), sys.stdin.read(), x]\n", 2);
    expect(r.results?.map((t) => t.output)).toEqual([[false, '', 1], [false, '', 2]]);
  });
});
