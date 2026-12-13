// BullMQ worker: claim -> judge -> commit (ARCHITECTURE.md §3.6).
//
// The job carries only the submission id. Everything about the submission, and
// every state change, goes through Postgres (claim_submission / commit_result /
// release_submission / mark_failed). Workers never write submissions or
// event_outbox directly (CLAUDE.md invariant #3).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import util from 'node:util';
import { DelayedError, UnrecoverableError, Worker } from 'bullmq';
import type { Job } from 'bullmq';
import { getProblem, PROBLEM_REGISTRY } from '../problems/index.js';
import { config } from '../shared/config.js';
import { db } from '../shared/db.js';
import type { SubmissionJob } from '../shared/queue.js';
import { initMetrics, startMetricsServer, workerMetrics } from '../shared/metrics.js';
import { createRedis, describeRedis } from '../shared/redis.js';
import { checkCapacity, countWorkersOnNode, detectPhysicalCores } from './capacity.js';
import { InfraError, LeaseHeld } from './errors.js';
import { judgeSubmission } from './judge.js';
import type { JudgeResult } from './judge.js';

initMetrics('worker');
const metrics = workerMetrics();
metrics.concurrency.set(config.workerConcurrency);

// Lease > container timeout + start-up and DB time (CLAUDE.md invariant #5).
const LEASE_MARGIN_SECONDS = 15;
if (config.leaseSeconds <= config.containerTimeoutSeconds + LEASE_MARGIN_SECONDS) {
  console.error(
    `[worker] LEASE_SECONDS (${config.leaseSeconds}) must exceed CONTAINER_TIMEOUT_SECONDS ` +
    `(${config.containerTimeoutSeconds}) + ${LEASE_MARGIN_SECONDS}s, or slow jobs get taken over`,
  );
  process.exit(1);
}

// Record which judge image this worker uses; with JUDGE_IMAGE_ID set, refuse to
// judge with any other (ARCHITECTURE.md §3.6 rule 4).
async function checkJudgeImage(): Promise<void> {
  let id: string;
  try {
    const { stdout } = await util.promisify(execFile)('docker', ['image', 'inspect', '--format', '{{.Id}}', config.judgeImage]);
    id = stdout.trim();
  } catch (err) {
    console.error(`[worker] cannot inspect judge image ${config.judgeImage}: ${(err as Error).message}`);
    process.exit(1);
  }
  if (config.judgeImageId && id !== config.judgeImageId) {
    console.error(`[worker] judge image ${config.judgeImage} is ${id}, expected JUDGE_IMAGE_ID=${config.judgeImageId}`);
    process.exit(1);
  }
  console.log(`[worker] judge image ${config.judgeImage} = ${id}`);
}
await checkJudgeImage();

// At most one sandbox per physical core on this machine, counting every worker on it
// (src/worker/capacity.ts). Checked at start-up, by rank: the lowest-numbered workers that
// fit always start (also after a restart); the ones beyond capacity refuse.
async function checkNodeCapacity(): Promise<void> {
  const { cores, source: coreSource } = config.nodePhysicalCores > 0
    ? { cores: config.nodePhysicalCores, source: 'NODE_PHYSICAL_CORES' }
    : await detectPhysicalCores();
  const { workers, rank, source: workerSource } = await countWorkersOnNode();
  const result = checkCapacity({
    workers, rank, concurrency: config.workerConcurrency, cores, allowOversubscription: config.allowCpuOversubscription,
  });
  const detail = `(cores: ${coreSource}; workers: ${workerSource})`;
  if (!result.ok) {
    console.error(`[worker] refusing to start: ${result.message} ${detail}`);
    process.exit(1);
  }
  (result.sandboxes > cores ? console.warn : console.log)(`[worker] capacity: ${result.message} ${detail}`);
}
await checkNodeCapacity();

// Lease holder name: hostname:pid:<random>. In a container the pid is always the same
// and a restarted container keeps its hostname, so without the random part a restarted
// worker would carry the dead one's name (and could release its leases). Chaos scripts
// match on the `hostname:` prefix.
export const WORKER_ID = `${os.hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;

type ClaimStatus = 'CLAIMED' | 'TAKEN_OVER' | 'DONE' | 'RUNNING' | 'FAILED' | 'PENDING' | 'MISSING';
type SubmissionRow = { code: string; language: string; problem_id: string; lease_until: Date | null; created_at: Date };

export type ProcessResult =
  | { outcome: 'committed'; result: JudgeResult }
  | { outcome: 'duplicate'; result: JudgeResult }
  | { outcome: 'skipped' };

async function claim(id: string): Promise<ClaimStatus> {
  const { rows } = await db.query<{ status: ClaimStatus }>(
    'SELECT claim_submission($1, $2, $3) AS status', [id, WORKER_ID, config.leaseSeconds],
  );
  return rows[0]!.status;
}

async function loadSubmission(id: string): Promise<SubmissionRow> {
  const { rows } = await db.query<SubmissionRow>(
    'SELECT code, language, problem_id, lease_until, created_at FROM submission_log WHERE id = $1', [id],
  );
  const row = rows[0];
  if (!row) throw new InfraError(`Submission ${id} vanished after claim`);
  return row;
}

// Contestant-facing failures that need no sandbox: a verdict, committed once.
function precheck(row: SubmissionRow): JudgeResult | null {
  if (row.language !== 'python') {
    return { status: 'RUNTIME_ERROR', output: '', error: `Unsupported language: ${row.language}`, instructions: 0, score: 0 };
  }
  if (!PROBLEM_REGISTRY[row.problem_id]) {
    return { status: 'RUNTIME_ERROR', output: '', error: `Unknown problemId: ${row.problem_id}`, instructions: 0, score: 0 };
  }
  return null;
}

async function processSubmission(id: string): Promise<ProcessResult> {
  // A DB error here propagates: nothing is claimed yet, BullMQ retries.
  const status = await claim(id);
  switch (status) {
    case 'CLAIMED':
      break;
    case 'TAKEN_OVER':
      // The previous holder's lease expired: it died, froze or lost its connection.
      metrics.leaseTakeovers.inc();
      console.log(`[worker] ${id}: took over an expired lease`);
      break;
    case 'DONE':
      console.log(`[worker] ${id} already DONE, skipping`);
      metrics.jobs.inc({ outcome: 'skipped', verdict: '' });
      return { outcome: 'skipped' };
    case 'RUNNING': {
      const { lease_until } = await loadSubmission(id);
      throw new LeaseHeld(id, lease_until);
    }
    case 'MISSING':
      // No row: retrying can never help.
      throw new UnrecoverableError(`Submission ${id} does not exist`);
    default:
      throw new InfraError(`Unexpected claim status ${status} for ${id}`);
  }

  // We hold the lease. On any error from here on, give it back and rethrow, so
  // the retry can claim at once instead of waiting for the lease to expire.
  try {
    const row = await loadSubmission(id);
    let result = precheck(row);
    if (!result) {
      const endJudge = metrics.judgeDuration.startTimer();
      result = await judgeSubmission({ submissionId: id, code: row.code, problem: getProblem(row.problem_id) });
      endJudge();
    }

    const { rows } = await db.query<{ committed: boolean }>(
      'SELECT commit_result($1, $2, $3, $4, $5) AS committed',
      [id, result.status, result.score, result.instructions, result.error || null],
    );
    const committed = rows[0]!.committed;
    if (!committed) {
      metrics.duplicateCommits.inc();
      metrics.jobs.inc({ outcome: 'duplicate', verdict: result.status });
      console.warn(`[worker] duplicate run for ${id}: already committed, result discarded`);
      return { outcome: 'duplicate', result };
    }
    metrics.jobs.inc({ outcome: 'committed', verdict: result.status });
    metrics.timeToVerdict.observe((Date.now() - row.created_at.getTime()) / 1000);
    console.log(`[worker] ${id}: ${result.status} score=${result.score} instructions=${result.instructions}`);
    return { outcome: 'committed', result };
  } catch (err) {
    metrics.infraErrors.inc({ kind: (err as Error).name });
    const released = await db.query<{ ok: boolean }>('SELECT release_submission($1, $2) AS ok', [id, WORKER_ID])
      .then((r) => r.rows[0]?.ok ?? false)
      .catch((releaseErr: Error) => {
        console.error(`[worker] could not release ${id}: ${releaseErr.message}`);
        return false;
      });
    console.error(`[worker] ${id} failed (${(err as Error).name}, released=${released}): ${(err as Error).message}`);
    throw err;
  }
}

// Another worker's live lease: wait until it expires instead of retrying with
// backoff. Moving the job to delayed uses no attempt (attempts are for infra
// errors), and retries exactly when a takeover becomes possible: by then the holder
// has committed (claim returns DONE) or died (claim succeeds).
const LEASE_RETRY_SLACK_MS = 1_000;

async function processJob(job: Job<SubmissionJob>, token?: string): Promise<ProcessResult> {
  metrics.active.inc();
  try {
    return await processSubmission(job.data.submissionId);
  } catch (err) {
    if (!(err instanceof LeaseHeld)) throw err;
    const retryAt = (err.leaseUntil?.getTime() ?? Date.now() + config.jobBackoffMs) + LEASE_RETRY_SLACK_MS;
    console.log(`[worker] ${job.data.submissionId} leased elsewhere, retrying at ${new Date(retryAt).toISOString()}`);
    await job.moveToDelayed(retryAt, token);
    throw new DelayedError();
  } finally {
    metrics.active.dec();
  }
}

export const worker = new Worker<SubmissionJob, ProcessResult>(
  config.queueName,
  processJob,
  {
    connection: createRedis('blocking'),
    concurrency: config.workerConcurrency,
    // A job whose worker keeps dying is failed after 2 stalls (poison submission).
    maxStalledCount: 2,
  },
);

// Fires on every failed attempt; only the final one (job now in the failed set,
// the DLQ) marks the row FAILED, shown to the contestant as SYSTEM_ERROR.
worker.on('failed', (job, err) => {
  if (!job) return;
  void (async () => {
    const state = await job.getState();
    if (state !== 'failed') return; // will be retried
    const id = job.data.submissionId;
    const reason = `${err.name}: ${err.message}`.slice(0, 2000);
    metrics.deadLettered.inc();
    const { rows } = await db.query<{ ok: boolean }>('SELECT mark_failed($1, $2, $3) AS ok', [id, 'SYSTEM_ERROR', reason]);
    console.error(`[worker] ${id} FAILED after ${job.attemptsMade} attempts (marked=${rows[0]?.ok}): ${reason}`);
  })().catch((markErr: Error) => {
    // Row stays RUNNING/PENDING; the reconciler's attempts cap marks it FAILED.
    console.error(`[worker] could not mark ${job.data.submissionId} FAILED: ${markErr.message}`);
  });
});

// BullMQ's own (duplicated) connections report through this event; without a listener
// every reconnect during a Redis failover prints a full stack trace.
worker.on('error', (err) => console.error(`[worker] queue connection: ${err.message}`));

worker.on('ready', () => console.log(`[worker] ${WORKER_ID} ready, concurrency=${config.workerConcurrency}, lease=${config.leaseSeconds}s, redis: ${describeRedis()}`));

const metricsServer = startMetricsServer(config.metricsPort);

// Graceful shutdown: close() waits for running jobs (and their containers) to finish.
async function shutdown(signal: string) {
  console.log(`[worker] ${signal} received, finishing running jobs`);
  await worker.close();
  metricsServer.close();
  await db.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
