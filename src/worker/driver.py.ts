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
// ------------------------------------------------------------

export function buildDriverScript(
  contestantCode: string,
  entryFunctionName: string,
  testTimeLimitSeconds: number,
): string {
  return `
import sys
import json
import signal

class TestTimeout(Exception):
    pass

def __timeout_handler(signum, frame):
    raise TestTimeout()

signal.signal(signal.SIGALRM, __timeout_handler)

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
    with open('/app/tests.json') as f:
        tests = json.load(f)

    results = []

    for test in tests:
        signal.alarm(${testTimeLimitSeconds})
        counter = __OpcodeCounter()

        try:
            sys.settrace(counter.tracer)
            output = ${entryFunctionName}(**test)
            results.append({
                "ok": True,
                "output": output,
                "instructions": counter.count,
            })
        except TestTimeout:
            results.append({
                "ok": False,
                "error": "TIME_LIMIT_EXCEEDED",
                "instructions": counter.count,
            })
        except Exception as e:
            results.append({
                "ok": False,
                "error": f"{type(e).__name__}: {e}",
                "instructions": counter.count,
            })
        finally:
            sys.settrace(None)
            signal.alarm(0)

    print(json.dumps(results))

if __name__ == "__main__":
    __run_all()
`;
}
