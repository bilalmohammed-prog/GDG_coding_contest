// Runs one submission in a Docker sandbox and scores it. No database access:
// persisting the result is the caller's job (src/worker/worker.ts).
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import util from 'node:util';
import type { ProblemModule } from '../problems/types.js';
import { getProblem } from '../problems/index.js';
import { config } from '../shared/config.js';
import { buildDriverScript } from './driver.py.js';

const execFilePromise = util.promisify(execFile);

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
// Sandbox flags. ONE container for the whole submission; all
// test cases run inside it, in-process, driven by driver.py.
// These flags are an invariant (CLAUDE.md #7): never weaken them.
// ------------------------------------------------------------
export function buildDockerArgs(opts: {
  solutionPath: string;
  testsPath: string;
  image: string;
  containerTimeoutSeconds: number;
}): string[] {
  return [
    'run', '--rm',
    '--memory=128m',
    '--cpus=0.5',
    '--pids-limit=20',
    '--network=none',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m',
    '-e', 'PYTHONHASHSEED=0',
    '-v', `${opts.solutionPath}:/app/driver.py:ro`,
    '-v', `${opts.testsPath}:/app/tests.json:ro`,
    opts.image,
    'timeout', `${opts.containerTimeoutSeconds}s`,
    'python', '/app/driver.py',
  ];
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
  testTimeLimitSeconds: number,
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
        ? { status: 'TIME_LIMIT_EXCEEDED', message: `Time Limit Exceeded on test case ${i + 1} (${testTimeLimitSeconds}.0s limit reached)` }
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

// Phase 0 keeps today's behaviour: every failure, including Docker or disk
// failures, becomes a RUNTIME_ERROR verdict. Phase 1 splits these into
// verdicts vs. InfraError (CLAUDE.md invariant #6).
export async function judgeSubmission(sub: {
  jobId: string;
  code: string;
  language: string;
  problemId: string;
}): Promise<JudgeResult> {
  const result: JudgeResult = { status: 'ACCEPTED', output: '', error: '', instructions: 0, score: 0 };
  const jobDir = path.join(config.jobDir, `job_${sub.jobId}`);

  try {
    if (sub.language !== 'python') {
      throw new Error(`Unsupported language: ${sub.language}`);
    }
    const problem = getProblem(sub.problemId);

    await fs.mkdir(jobDir, { recursive: true });
    const solutionPath = path.join(jobDir, 'driver.py');
    const testsPath = path.join(jobDir, 'tests.json');
    await fs.writeFile(solutionPath, buildDriverScript(sub.code, problem.entryFunctionName, config.testTimeLimitSeconds));
    await fs.writeFile(testsPath, JSON.stringify(problem.testCases));

    const dockerArgs = buildDockerArgs({
      solutionPath,
      testsPath,
      image: config.judgeImage,
      containerTimeoutSeconds: config.containerTimeoutSeconds,
    });

    let stdout: string;
    try {
      ({ stdout } = await execFilePromise('docker', dockerArgs, { maxBuffer: 10 * 1024 * 1024 }));
    } catch (err: any) {
      // The outer `timeout` firing means the WHOLE container blew its budget
      // (e.g. an infinite loop that also ignores SIGALRM). Per-test TLEs are
      // caught inside driver.py and arrive as normal JSON output.
      if (err.code === 124 || err.signal === 'SIGTERM' || err.killed) {
        result.status = 'TIME_LIMIT_EXCEEDED';
        result.error = `Container exceeded ${config.containerTimeoutSeconds}s overall limit`;
      } else {
        result.status = 'RUNTIME_ERROR';
        result.error = err.stderr?.trim() || err.stdout?.trim() || err.message;
      }
      return result;
    }

    let driverResults: DriverTestResult[];
    try {
      driverResults = JSON.parse(stdout.trim());
      if (!Array.isArray(driverResults)) {
        throw new Error('Driver output must be a JSON array');
      }
    } catch (err) {
      result.status = 'RUNTIME_ERROR';
      result.error = `Malformed driver output: ${(err as Error).message}`;
      return result;
    }

    return { ...result, ...scoreDriverResults(problem, driverResults, config.testTimeLimitSeconds) };
  } catch (err) {
    result.status = 'RUNTIME_ERROR';
    result.error = (err as Error).message || 'Unknown error';
    return result;
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true });
  }
}
