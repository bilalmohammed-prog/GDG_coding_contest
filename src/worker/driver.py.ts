// ------------------------------------------------------------
// The scripts that run INSIDE the sandbox container (Phase 6: out-of-process
// measurement, ARCHITECTURE.md §3.6 rule 4 and §4.7).
//
// Two processes, so the contestant's code never runs in the process that judges it:
//
//   /app/driver.py   the trusted PARENT. Reads the worker's nonce and the tests from
//                    stdin (never on disk), runs each test in a fresh child process,
//                    measures it from outside and prints one result line with the nonce.
//   /app/child.py    the CHILD bootstrap, one fresh `python` per test. Gets only its own
//                    test's arguments and a per-test token on stdin, installs the opcode
//                    tracer and an audit hook, then runs /app/solution.py and calls the
//                    entry function.
//   /app/solution.py the contestant's code, unchanged.
//
// What the parent measures from outside (the contestant can't touch it):
//   - CPU time: the kernel's count for the child (getrusage(RUSAGE_CHILDREN) around
//     its wait), including the child's start-up. A test is TLE if it's over the limit.
//   - Limits, set on the child by the kernel before it runs any code: RLIMIT_CPU per
//     test (SIGXCPU at GRACE x the limit, SIGKILL 1 s later) and RLIMIT_NPROC = 0 (no
//     fork: nothing can run outside the measurement or survive the test). The wall-clock
//     limit is the parent's own deadline: past it, the child is killed (TLE).
//   - Isolation: each child starts as a new interpreter (not a fork of the parent, so no
//     inherited memory) and holds only its own test's arguments. Expected answers never
//     enter the sandbox: the worker checks the outputs. Between tests the parent wipes
//     what a child could leave behind (/tmp, /dev/shm, SysV IPC); no process survives.
//   - Its own integrity: the parent is non-dumpable (PR_SET_DUMPABLE = 0), so a child
//     running as the same user can't open /proc/<parent>/fd, mem or environ. The shell
//     and `timeout` above it are dumpable, so a child could still reach the container's
//     stdout through them: the worker's per-run nonce, which no child ever sees, marks
//     the real result line. A parent that is killed exits non-zero: never ACCEPTED.
//
// What stays inside the child, so it is harder to forge but NOT tamper-proof: the opcode
// count. Counting opcodes means tracing the interpreter that runs the code, and that
// process can, in principle, rewrite its own memory. The child makes it hard: the tracer
// is installed before the contestant's code and keeps its state in default arguments
// (closure cells can be rewritten without an audit event; defaults can't), the counter is
// an itertools.count (it can only go up), and an audit hook, which can't be removed,
// blocks the known routes: sys.settrace/setprofile, reaching frames (_getframe,
// tracebacks, generators, gc), replacing the tracer's or the hook's code or defaults,
// ctypes and test modules, /proc and /dev (except /dev/shm, which the parent wipes),
// symlinks, exec and signals. The result must carry a per-test token the contestant can't
// read, and a passing test that counted 0 opcodes is rejected. Python's docs say audit
// hooks are not a sandbox; the per-test score cap (1 point) bounds the gain.
//
// Opcode counting is unchanged: sys.settrace with f_trace_opcodes, only inside the entry
// call and what it calls; C builtins (sorted(), dict, ...) count as one call.
//
// CPU time is the same on identical nodes, not on any hardware: a slower core needs more
// CPU time for the same work (1.12 s on a P-core, 1.74 s on an E-core). Like other
// judges, the design assumes identical worker nodes.
// ------------------------------------------------------------

export const CPU_GRACE_FACTOR = 1.2;

export type DriverLimits = {
  /** Per-test CPU time limit, in milliseconds: decides TLE. */
  testCpuLimitMs: number;
  /** Per-test wall-clock limit, in milliseconds: a backstop for code that sleeps or blocks. */
  testWallLimitMs: number;
};

/** Per-test RLIMIT_CPU of a child, in seconds: soft (SIGXCPU) and hard (SIGKILL). */
export function testCpuRlimit(limits: DriverLimits): { soft: number; hard: number } {
  const soft = Math.ceil((limits.testCpuLimitMs * CPU_GRACE_FACTOR) / 1000);
  return { soft, hard: soft + 1 };
}

/** Where the scripts are mounted in the sandbox (src/worker/judge.ts). */
export const SANDBOX_PATHS = { driver: '/app/driver.py', child: '/app/child.py', solution: '/app/solution.py' } as const;

// ------------------------------------------------------------
// The parent. Input on stdin: {"nonce": str, "tests": [ {argument: value}, ... ]}.
// Output on stdout, one line: {"nonce": str, "results": [ per-test result ]}, where a
// result is {"ok": true, "output": ..., "instructions": n} or {"ok": false, "error": str,
// "instructions": n}; error "TIME_LIMIT_EXCEEDED" marks a time limit.
// ------------------------------------------------------------
export function buildParentScript(limits: DriverLimits): string {
  const limitSeconds = limits.testCpuLimitMs / 1000;
  const wallSeconds = limits.testWallLimitMs / 1000;
  const { soft, hard } = testCpuRlimit(limits);
  return `
import ctypes, json, os, resource, secrets, select, shutil, signal, subprocess, sys, time

CPU_LIMIT = ${limitSeconds}
WALL_LIMIT = ${wallSeconds}
CPU_SOFT, CPU_HARD = ${soft}, ${hard}
MAX_RESULT_BYTES = 10 * 1024 * 1024
CHILD = "${SANDBOX_PATHS.child}"
TLE = "TIME_LIMIT_EXCEEDED"

libc = ctypes.CDLL(None, use_errno=True)
PR_SET_DUMPABLE = 4
# Non-dumpable: the test processes (same user) can't open /proc/<this pid>/fd, mem or environ.
if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
    raise SystemExit("prctl(PR_SET_DUMPABLE) failed")

def child_limits():
    # Runs in the child after fork, before exec: the kernel enforces these, the
    # contestant's code can only lower them.
    resource.setrlimit(resource.RLIMIT_CPU, (CPU_SOFT, CPU_HARD))
    resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))

def cpu_of_children():
    r = resource.getrusage(resource.RUSAGE_CHILDREN)
    return r.ru_utime + r.ru_stime

def _unlock(top):
    # A test process may have made directories unreadable or unwritable (same user):
    # open them up, top-down, so everything under them can be removed.
    try:
        os.chmod(top, 0o700)
    except OSError:
        return
    for dirpath, dirnames, _files in os.walk(top):
        for d in dirnames:
            try:
                os.chmod(os.path.join(dirpath, d), 0o700)
            except OSError:
                pass

def wipe(top):
    try:
        names = os.listdir(top)
    except OSError:
        return
    for name in names:
        p = os.path.join(top, name)
        try:
            if os.path.isdir(p) and not os.path.islink(p):
                _unlock(p)
                shutil.rmtree(p, ignore_errors=True)
            else:
                os.unlink(p)
        except OSError:
            pass

def clear_sysv_ipc():
    IPC_RMID = 0
    for kind in ("shm", "sem", "msg"):
        try:
            with open("/proc/sysvipc/" + kind) as f:
                rows = f.read().splitlines()[1:]
        except OSError:
            continue
        for row in rows:
            ident = int(row.split()[1])
            if kind == "shm":
                libc.shmctl(ident, IPC_RMID, None)
            elif kind == "sem":
                libc.semctl(ident, 0, IPC_RMID)
            else:
                libc.msgctl(ident, IPC_RMID, None)

def clean_up():
    # What one test's process could leave for the next: files and IPC objects.
    # (No process can survive: children can't fork, and each child is killed.)
    for top in ("/tmp", "/dev/shm", "/dev/mqueue"):
        wipe(top)
    clear_sysv_ipc()

def parse_result(data, token):
    # Exactly one line, the child bootstrap's, carrying this test's token. Anything else
    # (a forged line, extra output on the result pipe) fails the test.
    lines = [l for l in data.split(b"\\n") if l.strip()]
    if len(lines) != 1:
        return None
    try:
        msg = json.loads(lines[0])
    except ValueError:
        return None
    if not isinstance(msg, dict) or msg.get("token") != token or not isinstance(msg.get("ok"), bool):
        return None
    n = msg.get("instructions")
    if type(n) is not int or n < 0:
        return None
    if msg["ok"]:
        return {"ok": True, "output": msg.get("output"), "instructions": n}
    return {"ok": False, "error": str(msg.get("error", "error")), "instructions": n}

def run_test(args):
    token = secrets.token_hex(16)
    r, w = os.pipe()
    cpu_before = cpu_of_children()
    started = time.monotonic()
    child = subprocess.Popen(
        [sys.executable, "-s", "-S", CHILD, str(w)],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        pass_fds=(w,), close_fds=True, start_new_session=True,
        preexec_fn=child_limits, env={"PYTHONHASHSEED": "0"},
    )
    os.close(w)
    try:
        child.stdin.write(json.dumps({"token": token, "args": args}).encode())
        child.stdin.close()
    except (BrokenPipeError, OSError):
        pass
    deadline = started + WALL_LIMIT
    data = b""
    timed_out = False
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            timed_out = True
            break
        ready, _, _ = select.select([r], [], [], left)
        if not ready:
            timed_out = True
            break
        chunk = os.read(r, 65536)
        if not chunk:
            break
        data += chunk
        if len(data) > MAX_RESULT_BYTES:
            break
    os.close(r)
    if not timed_out:
        try:
            child.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            timed_out = True
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except OSError:
        pass
    child.wait()
    used = cpu_of_children() - cpu_before
    code = child.returncode

    if timed_out or used > CPU_LIMIT or code in (-signal.SIGXCPU,) or (code == -signal.SIGKILL and used >= CPU_SOFT):
        return {"ok": False, "error": TLE, "instructions": 0}
    if code == -signal.SIGKILL:
        return {"ok": False, "error": "Killed (memory limit of 128 MiB exceeded)", "instructions": 0}
    if code != 0:
        return {"ok": False, "error": "Test process exited with status %d" % code, "instructions": 0}
    result = parse_result(data, token)
    if result is None:
        return {"ok": False, "error": "No valid result from the test process", "instructions": 0}
    if result["ok"] and result["instructions"] == 0:
        return {"ok": False, "error": "Opcode count unavailable (tracing was disabled)", "instructions": 0}
    return result

def main():
    payload = json.loads(sys.stdin.buffer.read())
    nonce, tests = payload["nonce"], payload["tests"]
    del payload
    results = []
    for args in tests:
        results.append(run_test(args))
        clean_up()
    sys.stdout.write(json.dumps({"nonce": nonce, "results": results}) + "\\n")
    sys.stdout.flush()

main()
`;
}

// ------------------------------------------------------------
// The child bootstrap, one per test. argv[1]: the result pipe's fd. Input on stdin:
// {"token": str, "args": {argument: value}}. Output on the pipe, one line:
// {"token": str, "ok": bool, "output" | "error": ..., "instructions": n}.
// ------------------------------------------------------------

// Audit events the hook refuses once the contestant's code runs. Exported for the tests.
export const BLOCKED_EVENTS = [
  // the opcode counter
  'sys.settrace', 'sys.setprofile',
  // reaching other frames (the bootstrap's token and counter)
  'sys._getframe', 'sys._current_frames', 'gc.get_objects', 'gc.get_referrers', 'gc.get_referents',
  // running something else, or reaching other processes
  'os.exec', 'os.posix_spawn', 'os.spawn', 'os.system', 'os.fork', 'os.forkpty', 'subprocess.Popen',
  'os.kill', 'os.killpg', 'signal.pthread_kill',
  // paths around the /proc and /dev rule
  'os.symlink', 'os.link', 'os.chdir', 'os.fchdir', 'os.chroot',
] as const;
export const BLOCKED_MODULES = ['ctypes', '_ctypes', '_testcapi', '_testinternalcapi', '_testbuffer', '_xxsubinterpreters', '_posixsubprocess'] as const;

export function buildChildScript(entryFunctionName: string): string {
  const py = (xs: readonly string[]) => `frozenset((${xs.map((x) => JSON.stringify(x)).join(', ')},))`;
  return `
import itertools, json, os, sys
# Preloaded so no test pays for loading a library: the modules the previous (in-process)
# driver had loaded, plus heapq, which Counter.most_common imports on first use. Without
# this, each fresh test process would count those imports (~5,000 opcodes each).
import collections, functools, heapq, re, resource, signal, time
import collections.abc as __abcs
# Same idea for the ABC caches: the first isinstance(a_list, Mapping) in a process runs
# __subclasshook__ (55 opcodes in Counter(nums)), later ones hit the cache. Warm them for
# the builtin types, so every test process starts like the old driver's later tests.
for __t in (list, tuple, dict, set, frozenset, str, bytes, bytearray, int, float, bool,
            complex, range, type(None), type({}.keys()), type({}.values()), type({}.items()),
            type(iter([])), type(iter(())), type(iter({})), type(iter("")), type(iter(range(0))),
            type(reversed([])), type((x for x in ())), memoryview, slice, type(lambda: 0)):
    for __n in __abcs.__all__:
        __a = getattr(__abcs, __n)
        if isinstance(__a, type):
            issubclass(__t, __a)
del __t, __n, __a, __abcs

def __judge_hook(event, args,
                 _blocked=${py(BLOCKED_EVENTS)},
                 _modules=${py(BLOCKED_MODULES)},
                 _frame_attrs=frozenset(("tb_frame", "gi_frame", "cr_frame", "ag_frame", "f_back")),
                 _fn_attrs=frozenset(("__code__", "__defaults__", "__kwdefaults__")),
                 _dev_ok=frozenset(("/dev/null", "/dev/zero", "/dev/random", "/dev/urandom")),
                 _Err=RuntimeError, _NoFrame=ValueError, _str=str, _bytes=bytes, _int=int, _type=type,
                 _decode=bytes.decode, _split=str.split, _startswith=str.startswith, _join=str.join,
                 *, _protected=()):
    # State only in defaults. Unreachable once installed: the bootstrap removes its global
    # name, and hooks can't be listed. _protected (set just before installing) names the
    # functions whose code and defaults can't be replaced: this hook and the tracer.
    if event == "sys._getframe":
        # ValueError, not RuntimeError: the standard library calls _getframe to name the
        # caller's module (namedtuple, enum, typing) and falls back to a default on
        # ValueError ("call stack is not deep enough"), as on Pythons without frames.
        raise _NoFrame("blocked by the judge: sys._getframe")
    if event in _blocked:
        raise _Err("blocked by the judge: " + event)
    if event == "import" and args[0] in _modules:
        raise _Err("blocked by the judge: import " + args[0])
    if event == "object.__getattr__" and args[1] in _frame_attrs:
        raise _Err("blocked by the judge: " + args[1])
    if event == "object.__setattr__" and args[1] in _fn_attrs and (
            args[0] is _protected[0] or args[0] is _protected[1]):
        raise _Err("blocked by the judge: setting " + args[1])
    if event == "open":
        path = args[0]
        if _type(path) is _int or path is None:
            return
        if _type(path) is _bytes:
            path = _decode(path, "utf-8", "surrogateescape")
        if _type(path) is not _str:
            raise _Err("blocked by the judge: open of a non-str path")
        parts = [p for p in _split(path, "/") if p not in ("", ".")]
        if ".." in parts:
            raise _Err("blocked by the judge: '..' in a path")
        full = "/" + _join("/", parts)
        if full == "/proc" or _startswith(full, "/proc/") or (
                (full == "/dev" or _startswith(full, "/dev/")) and full not in _dev_ok
                and not _startswith(full, "/dev/shm/")):
            raise _Err("blocked by the judge: open " + full)

def __judge_main(_type=type, _str=str, _BaseException=BaseException, _NameError=NameError):
    global __judge_hook
    fd = int(sys.argv[1])
    os.set_inheritable(fd, False)
    out = os.fdopen(fd, "w")
    write, flush, dumps, exit_ = out.write, out.flush, json.dumps, os._exit
    request = json.loads(sys.stdin.read())
    token, args = request["token"], request["args"]
    del request
    with open("${SANDBOX_PATHS.solution}") as f:
        source = f.read()

    def report(result):
        result["token"] = token
        try:
            line = dumps(result)
        except _BaseException as e:
            line = dumps({"token": token, "ok": False, "instructions": result.get("instructions", 0),
                          "error": "Output is not JSON-serializable: " + _type(e).__name__})
        write(line + "\\n")
        flush()
        exit_(0)

    try:
        code = compile(source, "${SANDBOX_PATHS.solution}", "exec")
    except _BaseException as e:
        report({"ok": False, "error": "%s: %s" % (_type(e).__name__, e), "instructions": 0})

    # The opcode counter: state in defaults, not a closure (cell_contents can be set
    # without an audit event), counting with an itertools.count (it can only go up).
    step = itertools.count().__next__
    def tracer(frame, event, arg, _step=step, _self=None):
        if event == "call":
            frame.f_trace_opcodes = True
        elif event == "opcode":
            _step()
        return _self
    tracer.__defaults__ = (step, tracer)
    hook = __judge_hook
    del __judge_hook  # not reachable through import __main__
    hook.__kwdefaults__ = {"_protected": (hook, tracer)}
    sys.settrace(tracer)  # before the hook: from here on, nobody can change it
    sys.addaudithook(hook)
    del hook

    before = after = None
    namespace = {"__name__": "__main__", "__builtins__": __builtins__}
    try:
        exec(code, namespace)
        if "${entryFunctionName}" not in namespace:
            raise NameError("name '${entryFunctionName}' is not defined")
        fn = namespace["${entryFunctionName}"]
        before = step()
        try:
            output = fn(**args)
        finally:
            after = step()
        result = {"ok": True, "output": output}
    except _BaseException as e:
        try:
            message = "%s: %s" % (_type(e).__name__, e)
        except _BaseException:
            message = _type(e).__name__
        result = {"ok": False, "error": message}
    # Opcodes inside the entry call only: the window between the two step() calls,
    # minus the first step() itself.
    result["instructions"] = after - before - 1 if before is not None and after is not None else 0
    report(result)

__judge_main()
`;
}
