// ------------------------------------------------------------
// Build the driver script that runs INSIDE the container.
//
// Generic across problems: takes the entry function name so it
// isn't hardcoded to any one problem. Each test case is handed
// to the contestant's function as **kwargs matching the JSON
// keys in tests.json (so any problem's TestCase shape works,
// as long as its field names match the function's parameter
// names).
//
// Instruction counting: sys.settrace with f_trace_opcodes=True,
// scoped to only the entry-function call and everything it
// calls into (nested helper functions the contestant defines).
// This does NOT count inside C-implemented builtins (sorted(),
// dict, etc) — same caveat as V8 native calls, unavoidable
// without privileged perf access.
//
// Time limits are CPU time, not wall-clock (ARCHITECTURE.md §3.6
// rule 4), so a busy machine can't turn a pass into a TLE:
//   - Verdict: a test is TLE if its measured CPU time
//     (ru_utime + ru_stime, from getrusage around the call) is
//     over the limit, whether or not the timer fired.
//   - Stop: ITIMER_PROF fires at GRACE x the limit (and every
//     REARM s after, in case the code swallows the exception),
//     so near-limit noise doesn't decide the verdict.
//   - Enforce: the code can disarm the timer, so RLIMIT_CPU
//     caps the whole run; the kernel kills the process at the
//     hard limit, which the code cannot raise.
//   - No fork: RLIMIT_NPROC = 0, so work can't move into a child
//     process that neither the CPU measurement nor the opcode
//     counter sees. Needs a non-root sandbox user: root ignores it.
//   - Idle: a per-test wall-clock limit (ITIMER_REAL), set well
//     above the CPU limit / CPU share, stops code that sleeps or
//     blocks without ever deciding a CPU-bound verdict.
// The container's `timeout` stays as the whole-run backstop.
//
// CPU time is the same on identical nodes, not on any hardware:
// a slower core needs more CPU time for the same work (measured on
// a hybrid laptop CPU: 1.12 s on a P-core, 1.74 s on an E-core).
// Like other judges, the design assumes identical worker nodes.
// ------------------------------------------------------------

export const CPU_GRACE_FACTOR = 1.2;
const REARM_SECONDS = 0.5;

export type DriverLimits = {
  /** Per-test CPU time limit, in milliseconds: decides TLE. */
  testCpuLimitMs: number;
  /** Per-test wall-clock limit, in milliseconds: a backstop for code that sleeps or blocks. */
  testWallLimitMs: number;
  /** Number of test cases: sizes the whole-run RLIMIT_CPU budget. */
  testCount: number;
};

/** Whole-run CPU budget in seconds: soft (SIGXCPU) and hard (SIGKILL). */
export function cpuRlimit(limits: DriverLimits): { soft: number; hard: number } {
  const soft = Math.ceil((limits.testCount * limits.testCpuLimitMs * CPU_GRACE_FACTOR) / 1000) + 1;
  return { soft, hard: soft + 2 };
}

export function buildDriverScript(
  contestantCode: string,
  entryFunctionName: string,
  limits: DriverLimits,
): string {
  const limitSeconds = limits.testCpuLimitMs / 1000;
  const wallSeconds = limits.testWallLimitMs / 1000;
  const { soft, hard } = cpuRlimit(limits);
  return `
import sys
import json
import resource
import signal
import time

class TestTimeout(BaseException):
    pass

def __timeout_handler(signum, frame):
    raise TestTimeout()

def __wall_seconds():
    return time.monotonic()

def __cpu_seconds():
    r = resource.getrusage(resource.RUSAGE_SELF)
    return r.ru_utime + r.ru_stime

signal.signal(signal.SIGPROF, __timeout_handler)
signal.signal(signal.SIGALRM, __timeout_handler)
resource.setrlimit(resource.RLIMIT_CPU, (${soft}, ${hard}))
resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))

${contestantCode}

class __OpcodeCounter:
    def __init__(self):
        self.count = 0

    def tracer(self, frame, event, arg):
        if event == 'call':
            frame.f_trace_opcodes = True
        elif event == 'opcode':
            self.count += 1
        return self.tracer

def __run_all():
    # Not named f: a local would shadow an entry function of that name.
    with open('/app/tests.json') as __tests_file:
        tests = json.load(__tests_file)

    results = []

    for test in tests:
        counter = __OpcodeCounter()
        result = None
        started = __cpu_seconds()
        wall_started = __wall_seconds()
        signal.setitimer(signal.ITIMER_PROF, ${limitSeconds * CPU_GRACE_FACTOR}, ${REARM_SECONDS})
        signal.setitimer(signal.ITIMER_REAL, ${wallSeconds}, ${REARM_SECONDS})

        # Outer try: the timer can fire anywhere, including while formatting
        # the contestant's exception (which runs their __str__).
        try:
            try:
                sys.settrace(counter.tracer)
                output = ${entryFunctionName}(**test)
                result = {"ok": True, "output": output}
            except TestTimeout:
                raise
            except Exception as e:
                result = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        except TestTimeout:
            result = {"ok": False, "error": "TIME_LIMIT_EXCEEDED"}
        finally:
            signal.setitimer(signal.ITIMER_PROF, 0)
            signal.setitimer(signal.ITIMER_REAL, 0)
            sys.settrace(None)

        if __cpu_seconds() - started > ${limitSeconds} or __wall_seconds() - wall_started > ${wallSeconds}:
            result = {"ok": False, "error": "TIME_LIMIT_EXCEEDED"}
        result["instructions"] = counter.count
        results.append(result)

    print(json.dumps(results))

if __name__ == "__main__":
    __run_all()
`;
}
