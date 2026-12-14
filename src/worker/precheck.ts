// Checks before judging that need no sandbox.
//
// The API already rejects unknown problems and languages with a 400, so a submission
// that gets here with one can only mean this worker is older (or newer) than the API
// that accepted it: version skew, during a rolling update, a deploy in the wrong order,
// a rollback, or a worker left on an old image (ARCHITECTURE.md §4.3). That's the
// judge's fault, not the contestant's: throw VersionSkew (an InfraError) so the job is
// retried, instead of committing a permanent RUNTIME_ERROR on code that may be correct.
import type { ProblemModule } from '../problems/types.js';
import { VersionSkew } from './errors.js';

export function checkJudgeable(
  row: { problem_id: string; language: string },
  problems: Readonly<Record<string, ProblemModule>>,
  languages: ReadonlySet<string>,
): ProblemModule {
  if (!languages.has(row.language)) {
    throw new VersionSkew(`Unsupported language ${row.language}: the API accepted it, this worker doesn't know it`);
  }
  const problem = problems[row.problem_id];
  if (!problem) {
    throw new VersionSkew(`Unknown problemId ${row.problem_id}: the API accepted it, this worker doesn't know it`);
  }
  return problem;
}
