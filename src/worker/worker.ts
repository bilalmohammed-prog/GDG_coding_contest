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
import { DelayedError, Queue, UnrecoverableError, Worker } from 'bullmq';
import type { Job } from 'bullmq';
import { getProblem, PROBLEM_REGISTRY } from '../problems/index.js';
import { config } from '../shared/config.js';
import { db } from '../shared/db.js';
import type { SubmissionJob } from '../shared/queue.js';
import { getLogger } from '../shared/logger.js';
import type { Logger } from '../shared/logger.js';
import { initMetrics, startMetricsServer, workerMetrics } from '../shared/metrics.js';
import { createRedis, describeRedis } from '../shared/redis.js';
import { contextFromTraceparent, SpanKind, withSpan } from '../shared/tracing.js';
import { checkCapacity, countWorkersOnNode, detectPhysicalCores, listWorkerPods, rankWorkerPods, waitForCapacity } from './capacity.js';
import { InfraError, LeaseHeld } from './errors.js';
import { FetchWatchdog, startFetchWatchdog } from './fetchWatchdog.js';
import { judgeSubmission } from './judge.js';
import type { JudgeResult } from './judge.js';

const log = getLogger('worker');
initMetrics('worker');
const metrics = workerMetrics();
metrics.concurrency.set(config.workerConcurrency);

// Lease > container timeout + start-up and DB time (CLAUDE.md invariant #5).
const LEASE_MARGIN_SECONDS = 15;
if (config.leaseSeconds <= config.containerTimeoutSeconds + LEASE_MARGIN_SECONDS) {
  log.fatal(
    `LEASE_SECONDS (${config.leaseSeconds}) must exceed CONTAINER_TIMEOUT_SECONDS ` +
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
    log.fatal({ image: config.judgeImage, err: (err as Error).message }, 'cannot inspect judge image');
    process.exit(1);
  }
  if (config.judgeImageId && id !== config.judgeImageId) {
    log.fatal({ image: config.judgeImage, id, expected: config.judgeImageId }, 'judge image differs from JUDGE_IMAGE_ID');
    process.exit(1);
  }
  log.info({ image: config.judgeImage, id }, 'judge image');
}
await checkJudgeImage();

// At most one sandbox per physical core on this machine, counting every worker on it
// (src/worker/capacity.ts). Checked at start-up, by rank: the lowest-numbered workers that
// fit always start (also after a restart); the ones beyond capacity refuse.
async function checkNodeCapacity(): Promise<void> {
  const { cores, source: coreSource } = config.nodePhysicalCores > 0
    ? { cores: config.nodePhysicalCores, source: 'NODE_PHYSICAL_CORES' }
    : await detectPhysicalCores();
  const check = (r: { workers: number; rank: number }) => checkCapacity({
    workers: r.workers, rank: r.rank, concurrency: config.workerConcurrency, cores, allowOversubscription: config.allowCpuOversubscription,
  });
  let result;
  let workerSource;
  if (config.podName) {
    // Kubernetes: count worker pods on this node, draining ones included, and wait for
    // drains to finish rather than oversubscribe (capacity.ts). Until this passes the
    // metrics port isn't open, so the pod isn't Ready and a rolling update holds.
    workerSource = `pods ${config.workerPodSelector} on node ${config.nodeName || '(any)'}`;
    ({ result } = await waitForCapacity({
      count: async () => rankWorkerPods(await listWorkerPods({
        namespace: config.podNamespace, nodeName: config.nodeName, selector: config.workerPodSelector,
      }), config.podName),
      check,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      onWait: (r, c) => log.info(`waiting for ${r.draining} draining worker pod(s): ${c.message}`),
    }, { maxWaitMs: (config.containerTimeoutSeconds + LEASE_MARGIN_SECONDS + 10) * 1000, pollMs: 2_000 }));
  } else {
    const counted = await countWorkersOnNode();
    workerSource = counted.source;
    result = check(counted);
  }
  const detail = `(cores: ${coreSource}; workers: ${workerSource})`;
  if (!result.ok) {
    log.fatal(`refusing to start: ${result.message} ${detail}`);
    process.exit(1);
  }
  log[result.sandboxes > cores ? 'warn' : 'info'](`capacity: ${result.message} ${detail}`);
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

async function processSubmission(id: string, jlog: Logger): Promise<ProcessResult> {
  // A DB error here propagates: nothing is claimed yet, BullMQ retries.
  const status = await claim(id);
  switch (status) {
    case 'CLAIMED':
      break;
    case 'TAKEN_OVER':
      // The previous holder's lease expired: it died, froze or lost its connection.
      metrics.leaseTakeovers.inc();
      jlog.info('took over an expired lease');
      break;
    case 'DONE':
      jlog.info('already DONE, skipping');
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
      const problem = getProblem(row.problem_id);
      result = await withSpan('sandbox run', { attributes: { 'judge.problem': row.problem_id } }, async (span) => {
        const r = await judgeSubmission({ submissionId: id, code: row.code, problem });
        span.setAttributes({ 'judge.verdict': r.status, 'judge.score': r.score, 'judge.instructions': r.instructions });
        return r;
      });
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
      jlog.warn('duplicate run: commit_result returned false (already DONE), result discarded');
      return { outcome: 'duplicate', result };
    }
    metrics.jobs.inc({ outcome: 'committed', verdict: result.status });
    metrics.timeToVerdict.observe((Date.now() - row.created_at.getTime()) / 1000);
    jlog.info({ verdict: result.status, score: result.score, instructions: result.instructions }, 'committed');
    return { outcome: 'committed', result };
  } catch (err) {
    metrics.infraErrors.inc({ kind: (err as Error).name });
    const released = await db.query<{ ok: boolean }>('SELECT release_submission($1, $2) AS ok', [id, WORKER_ID])
      .then((r) => r.rows[0]?.ok ?? false)
      .catch((releaseErr: Error) => {
        jlog.error({ err: releaseErr.message }, 'could not release lease');
        return false;
      });
    jlog.error({ errName: (err as Error).name, err: (err as Error).message, released }, 'attempt failed');
    throw err;
  }
}

// Another worker's live lease: wait until it expires instead of retrying with
// backoff. Moving the job to delayed uses no attempt (attempts are for infra
// errors), and retries exactly when a takeover becomes possible: by then the holder
// has committed (claim returns DONE) or died (claim succeeds).
const LEASE_RETRY_SLACK_MS = 1_000;

// Trace context: from the job (set by the API), else from the row (a job re-added by
// the reconciler carries none). One small primary-key read, only for those jobs.
async function traceparentFor(job: Job<SubmissionJob>): Promise<string | null> {
  if (job.data.traceparent) return job.data.traceparent;
  const { rows } = await db.query<{ traceparent: string | null }>(
    'SELECT traceparent FROM submission_log WHERE id = $1', [job.data.submissionId],
  );
  return rows[0]?.traceparent ?? null;
}

async function processJob(job: Job<SubmissionJob>, token?: string): Promise<ProcessResult> {
  const id = job.data.submissionId;
  const attempt = job.attemptsMade + 1;
  const jlog = log.child({ submissionId: id, workerId: WORKER_ID, attempt });
  fetchWatchdog.jobStarted();
  metrics.active.inc();
  try {
    const parent = contextFromTraceparent(await traceparentFor(job));
    return await withSpan('judge submission', {
      kind: SpanKind.CONSUMER,
      parent,
      attributes: { 'submission.id': id, 'worker.id': WORKER_ID, 'job.attempt': attempt },
      // Waiting out another worker's lease is normal flow, not a failed span.
      isError: (err) => !(err instanceof DelayedError),
    }, async (span) => {
      try {
        const result = await processSubmission(id, jlog);
        span.setAttribute('judge.outcome', result.outcome);
        return result;
      } catch (err) {
        if (!(err instanceof LeaseHeld)) throw err;
        const retryAt = (err.leaseUntil?.getTime() ?? Date.now() + config.jobBackoffMs) + LEASE_RETRY_SLACK_MS;
        span.setAttribute('judge.outcome', 'lease-held');
        jlog.info({ retryAt: new Date(retryAt).toISOString() }, 'leased elsewhere, delayed until the lease expires');
        await job.moveToDelayed(retryAt, token);
        throw new DelayedError();
      }
    });
  } finally {
    metrics.active.dec();
    fetchWatchdog.jobEnded();
  }
}

const fetchWatchdog = new FetchWatchdog(config.fetchStallSeconds * 1000, config.workerConcurrency);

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
    log.error({ submissionId: id, workerId: WORKER_ID, attempt: job.attemptsMade, marked: rows[0]?.ok, reason }, 'FAILED: attempts used up (dead-lettered)');
  })().catch((markErr: Error) => {
    // Row stays RUNNING/PENDING; the reconciler's attempts cap marks it FAILED.
    log.error({ submissionId: job.data.submissionId, workerId: WORKER_ID, err: markErr.message }, 'could not mark FAILED');
  });
});

// BullMQ's own (duplicated) connections report through this event; without a listener
// every reconnect during a Redis failover prints a full stack trace.
worker.on('error', (err) => log.error({ workerId: WORKER_ID, err: err.message }, 'queue connection error'));

worker.on('ready', () => log.info({ workerId: WORKER_ID, concurrency: config.workerConcurrency, leaseSeconds: config.leaseSeconds, redis: describeRedis() }, 'ready'));

const metricsServer = startMetricsServer(config.metricsPort);

// Restart this worker if its fetch loop wedges (src/worker/fetchWatchdog.ts). The
// waiting count goes through a separate fail-fast connection, so a Redis outage
// skips the check instead of hanging it.
if (config.fetchStallSeconds > 0) {
  const watchQueue = new Queue(config.queueName, { connection: createRedis('command') });
  watchQueue.on('error', () => {}); // reported by the connection's own listener
  startFetchWatchdog({
    watchdog: fetchWatchdog,
    intervalMs: 5_000,
    waitingCount: () => watchQueue.getWaitingCount(),
    onStalled: ({ waiting, active, idleMs }) => {
      log.error(
        { workerId: WORKER_ID, waiting, active, concurrency: config.workerConcurrency, idleSeconds: Math.round(idleMs / 1000) },
        'fetch loop stalled: jobs are waiting but this worker takes none; restarting',
      );
      void exitAfterClose(1, 'fetch watchdog');
    },
  });
}

// Graceful shutdown: close() waits for running jobs (and their containers) to finish.
// For the watchdog, close() may itself hang on the wedged connection: exit after the
// longest a running job can take. Anything cut short is recovered by lease expiry.
async function exitAfterClose(code: number, reason: string) {
  log.info({ reason, workerId: WORKER_ID }, 'shutting down, finishing running jobs');
  // With no job running there's nothing to wait for (a wedged close() would only
  // delay the restart): 5 s. Otherwise the longest a running job can take.
  const limitMs = fetchWatchdog.activeJobs === 0 ? 5_000 : (config.containerTimeoutSeconds + LEASE_MARGIN_SECONDS) * 1000;
  const forced = new Promise<'forced'>((resolve) => setTimeout(() => resolve('forced'), limitMs).unref());
  const result = await Promise.race([worker.close().then(() => 'closed' as const), forced]);
  if (result === 'forced') log.warn({ workerId: WORKER_ID, limitMs }, 'close did not finish in time; exiting anyway');
  metricsServer.close();
  await Promise.race([db.end(), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  process.exit(code);
}
process.on('SIGTERM', () => void exitAfterClose(0, 'SIGTERM'));
process.on('SIGINT', () => void exitAfterClose(0, 'SIGINT'));
