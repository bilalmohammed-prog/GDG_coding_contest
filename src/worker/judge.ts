// Runs one submission in a Docker sandbox and scores it. No database access:
// claiming and committing are the caller's job (src/worker/worker.ts).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import util from 'node:util';
import type { ProblemModule } from '../problems/types.js';
import { config } from '../shared/config.js';
import { getLogger } from '../shared/logger.js';
import { buildChildScript, buildParentScript, SANDBOX_PATHS } from './driver.py.js';
import { InfraError } from './errors.js';

const execFilePromise = util.promisify(execFile);
const log = getLogger('judge');

export const POINTS_PER_TEST = 1;
export const ALL_PASSED_BONUS = 10;

export type Verdict = 'ACCEPTED' | 'WRONG_ANSWER' | 'TIME_LIMIT_EXCEEDED' | 'RUNTIME_ERROR';

export type JudgeResult = {
  status: Verdict;
  output: string;
  error: string;
  instructions: number;
  score: number;
};

// Driver reports, per test case: ok/output/error, PLUS an
// "instructions" count from the opcode tracer.
export type DriverTestResult =
  | { ok: true; output: unknown; instructions: number }
  | { ok: false; error: string; instructions: number };

// ------------------------------------------------------------
// Sandbox flags. ONE container for the whole submission; driver.py (the trusted
// parent) runs each test case in its own child process (src/worker/driver.py.ts).
// These flags are an invariant (CLAUDE.md #7): never weaken them.
//
// `-i`: the tests and the run's nonce go in on stdin, so they are never in a file
// a test process could read.
//
// The command is wrapped in `sh` so that Python's exit status comes back as the
// last stderr line (EXIT_MARKER) and the container itself exits 0. A non-zero
// exit from `docker run` then always means Docker or the sandbox failed (an
// InfraError), never the contestant: the daemon being down exits 1, exactly
// like a contestant's SyntaxError would if Python's status were passed through.
// ------------------------------------------------------------
export const EXIT_MARKER = '__JUDGE_EXIT=';

export function buildDockerArgs(opts: {
  /** Host paths of the three scripts (same path on host and worker: JOB_DIR). */
  driverPath: string;
  childPath: string;
  solutionPath: string;
  image: string;
  containerTimeoutSeconds: number;
  /** Local benchmarks only (SANDBOX_CPUSET): restricts which CPUs the sandbox may use. */
  cpuset?: string;
}): string[] {
  if (opts.cpuset !== undefined && opts.cpuset !== '' && !/^[0-9]+([,-][0-9]+)*$/.test(opts.cpuset)) {
    throw new Error(`Invalid cpuset "${opts.cpuset}"`);
  }
  if (!Number.isInteger(opts.containerTimeoutSeconds) || opts.containerTimeoutSeconds <= 0) {
    throw new Error(`containerTimeoutSeconds must be a positive integer, got ${opts.containerTimeoutSeconds}`);
  }
  return [
    'run', '--rm', '-i',
    '--memory=128m',
    '--cpus=0.5',
    '--pids-limit=20',
    '--network=none',
    // Non-root: RLIMIT_NPROC (no fork, set by the driver) is ignored for root.
    '--user=65534:65534',
    '--read-only',
    ...(opts.cpuset ? [`--cpuset-cpus=${opts.cpuset}`] : []),
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m',
    '-e', 'PYTHONHASHSEED=0',
    '-v', `${opts.driverPath}:${SANDBOX_PATHS.driver}:ro`,
    '-v', `${opts.childPath}:${SANDBOX_PATHS.child}:ro`,
    '-v', `${opts.solutionPath}:${SANDBOX_PATHS.solution}:ro`,
    opts.image,
    'sh', '-c',
    `timeout ${opts.containerTimeoutSeconds}s python ${SANDBOX_PATHS.driver}; echo "${EXIT_MARKER}$?" >&2`,
  ];
}

// What `execFile('docker', ...)` produced: either output, or the error it threw.
export type SandboxRun =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; error: NodeJS.ErrnoException & { code?: string | number; signal?: string | null; stderr?: string } };

export type SandboxOutcome =
  | { kind: 'output'; stdout: string }
  | { kind: 'verdict'; status: Verdict; error: string };

const KILLED_EXIT = 137; // SIGKILL: OOM killer at --memory, or the RLIMIT_CPU hard limit
const CPU_RLIMIT_EXIT = 152; // SIGXCPU: the whole-run RLIMIT_CPU soft limit
const TIMEOUT_EXIT = 124; // coreutils `timeout` fired

// Classify a sandbox run. Throws InfraError for anything that is the judge's
// fault; returns a verdict for anything that is the contestant's.
export function classifySandboxRun(run: SandboxRun, containerTimeoutSeconds: number): SandboxOutcome {
  if (!run.ok) {
    const err = run.error;
    // stdout over maxBuffer: the contestant printed too much. Deterministic, so a verdict.
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { kind: 'verdict', status: 'RUNTIME_ERROR', error: 'Output limit exceeded' };
    }
    // docker CLI missing (ENOENT), daemon unreachable (1), docker run failed (125),
    // sandbox shell missing (126/127), CLI killed (signal): all infrastructure.
    const detail = err.stderr?.trim() || err.message;
    throw new InfraError(`docker run failed (code=${String(err.code)}, signal=${err.signal ?? 'none'}): ${detail}`, { cause: err });
  }

  const lines = run.stderr.trimEnd().split('\n');
  const last = lines.pop() ?? '';
  if (!last.startsWith(EXIT_MARKER)) {
    throw new InfraError(`Sandbox exited without reporting a status: ${run.stderr.trim().slice(-500)}`);
  }
  const exitCode = Number(last.slice(EXIT_MARKER.length));
  const stderr = lines.join('\n').trim();

  if (exitCode === 0) return { kind: 'output', stdout: run.stdout };
  if (exitCode === TIMEOUT_EXIT) {
    return { kind: 'verdict', status: 'TIME_LIMIT_EXCEEDED', error: `Container exceeded ${containerTimeoutSeconds}s overall limit` };
  }
  if (exitCode === CPU_RLIMIT_EXIT) {
    return { kind: 'verdict', status: 'TIME_LIMIT_EXCEEDED', error: 'CPU time limit for the whole run exceeded' };
  }
  if (exitCode === KILLED_EXIT) {
    return { kind: 'verdict', status: 'RUNTIME_ERROR', error: 'Killed (memory limit of 128 MiB or CPU limit exceeded)' };
  }
  return { kind: 'verdict', status: 'RUNTIME_ERROR', error: stderr || run.stdout.trim() || `Exited with status ${exitCode}` };
}

// ------------------------------------------------------------
// Walk EVERY test case (no early break) so we can award partial
// credit. Each passing test contributes min(1, reference/actual)
// points. We remember the FIRST failure only, as the headline error.
//
//   - ALL passed  -> ACCEPTED, full score + bonus
//   - SOME passed -> WRONG_ANSWER, partial score, no bonus
//   - NONE passed -> the first failure's status, score 0
// ------------------------------------------------------------
export function scoreDriverResults(
  problem: ProblemModule,
  driverResults: DriverTestResult[],
  testCpuLimitMs: number,
): Pick<JudgeResult, 'status' | 'score' | 'instructions' | 'error'> {
  let totalInstructions = 0;
  let scoreAccumulated = 0;
  let passedCount = 0;
  let firstFailure: { status: Verdict; message: string } | null = null;

  for (let i = 0; i < problem.testCases.length; i++) {
    const testCase = problem.testCases[i];
    const testResult = driverResults[i];

    if (!testResult) {
      firstFailure ??= { status: 'RUNTIME_ERROR', message: `Missing result for test case ${i + 1}` };
      continue;
    }

    if (!testResult.ok) {
      firstFailure ??= testResult.error === 'TIME_LIMIT_EXCEEDED'
        ? { status: 'TIME_LIMIT_EXCEEDED', message: `Time Limit Exceeded on test case ${i + 1} (${testCpuLimitMs / 1000}s CPU limit)` }
        : { status: 'RUNTIME_ERROR', message: `Runtime error on test case ${i + 1}: ${testResult.error}` };
      continue;
    }

    let actual: unknown;
    try {
      actual = problem.validateOutput(testResult.output);
    } catch (err) {
      firstFailure ??= { status: 'WRONG_ANSWER', message: `Invalid output on test case ${i + 1}: ${(err as Error).message}` };
      continue;
    }

    if (!problem.answersMatch(actual, testCase)) {
      firstFailure ??= { status: 'WRONG_ANSWER', message: `Wrong answer on test case ${i + 1}` };
      continue;
    }

    passedCount++;
    totalInstructions += testResult.instructions;
    const ratio = problem.scoringReferenceInstructions / testResult.instructions;
    scoreAccumulated += Math.min(POINTS_PER_TEST, ratio * POINTS_PER_TEST);
  }

  if (passedCount === problem.testCases.length) {
    return {
      status: 'ACCEPTED',
      score: Math.round((scoreAccumulated + ALL_PASSED_BONUS) * 100) / 100,
      instructions: totalInstructions,
      error: '',
    };
  }
  if (passedCount > 0) {
    return {
      status: 'WRONG_ANSWER',
      score: Math.round(scoreAccumulated * 100) / 100,
      instructions: totalInstructions,
      error: firstFailure?.message ?? 'Some test cases failed',
    };
  }
  return {
    status: firstFailure?.status ?? 'WRONG_ANSWER',
    score: 0,
    instructions: totalInstructions,
    error: firstFailure?.message ?? 'All test cases failed',
  };
}

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

// `input` goes to the sandbox's stdin (the tests and the nonce, `docker run -i`).
async function runDocker(args: string[], input: string): Promise<SandboxRun> {
  try {
    const pending = execFilePromise('docker', args, { maxBuffer: MAX_OUTPUT_BYTES });
    // The sandbox may exit before reading all of it; that's the run's outcome, not an error here.
    pending.child.stdin?.on('error', () => undefined);
    pending.child.stdin?.end(input);
    const { stdout, stderr } = await pending;
    return { ok: true, stdout, stderr };
  } catch (error) {
    return { ok: false, error: error as Extract<SandboxRun, { ok: false }>['error'] };
  }
}

// The driver's result: the one stdout line carrying this run's nonce. The driver prints
// nothing else and the test processes' stdout is /dev/null, so any other output means
// something wrote to the container's stdout (a test process reaching it through /proc):
// the run fails rather than trusting either line. Returns null when malformed.
export function parseDriverOutput(stdout: string, nonce: string): DriverTestResult[] | null {
  const lines = stdout.split('\n').filter((l) => l.trim() !== '');
  if (lines.length !== 1) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(lines[0]!);
  } catch {
    return null;
  }
  if (typeof doc !== 'object' || doc === null) return null;
  const { nonce: got, results } = doc as { nonce?: unknown; results?: unknown };
  if (got !== nonce || !Array.isArray(results)) return null;
  return results as DriverTestResult[];
}

// Judge one submission: a pure function of (code, problem) apart from the sandbox.
// Returns a verdict for anything the contestant's code did; throws InfraError when
// the judge itself fails (disk, Docker), so the caller can release and retry.
export async function judgeSubmission(
  sub: { submissionId: string; code: string; problem: ProblemModule },
  run: (args: string[], input: string) => Promise<SandboxRun> = runDocker,
): Promise<JudgeResult> {
  const jobDir = path.join(config.jobDir, `job_${sub.submissionId}`);
  const driverPath = path.join(jobDir, 'driver.py');
  const childPath = path.join(jobDir, 'child.py');
  const solutionPath = path.join(jobDir, 'solution.py');
  // Marks the driver's real result line; no test process ever sees it.
  const nonce = randomBytes(16).toString('hex');

  try {
    try {
      await fs.mkdir(jobDir, { recursive: true });
      await fs.writeFile(driverPath, buildParentScript({
        testCpuLimitMs: config.testCpuLimitMs,
        testWallLimitMs: config.testWallLimitMs,
      }));
      await fs.writeFile(childPath, buildChildScript(sub.problem.entryFunctionName));
      await fs.writeFile(solutionPath, sub.code);
    } catch (err) {
      throw new InfraError(`Could not write job files to ${jobDir}: ${(err as Error).message}`, { cause: err });
    }

    const outcome = classifySandboxRun(
      await run(buildDockerArgs({
        driverPath,
        childPath,
        solutionPath,
        image: config.judgeImage,
        containerTimeoutSeconds: config.containerTimeoutSeconds,
        cpuset: config.sandboxCpuset,
      }), JSON.stringify({ nonce, tests: sub.problem.testCases })),
      config.containerTimeoutSeconds,
    );
    if (outcome.kind === 'verdict') {
      return { status: outcome.status, output: '', error: outcome.error, instructions: 0, score: 0 };
    }

    const driverResults = parseDriverOutput(outcome.stdout, nonce);
    if (!driverResults) {
      return { status: 'RUNTIME_ERROR', output: '', error: 'Malformed driver output (no single result line with this run\'s nonce)', instructions: 0, score: 0 };
    }

    return { output: '', ...scoreDriverResults(sub.problem, driverResults, config.testCpuLimitMs) };
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch((err: Error) => {
      log.error({ jobDir, err: err.message }, 'could not remove job directory');
    });
  }
}
