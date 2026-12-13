// Reconciler: finds submissions that fell through the cracks and puts them back
// on the queue (ARCHITECTURE.md §3.9). Postgres is the source of truth; this is
// what makes Redis "a delivery mechanism that can always be rebuilt from it".
//
// Every RECONCILER_INTERVAL_SECONDS, one pass:
//   1. pg_try_advisory_lock on a dedicated pg.Client. Another replica holds it -> skip.
//   2. find_stale_submissions: old PENDING rows, RUNNING rows past lease + grace.
//   3. For each, look the BullMQ job up and apply decide().
//   4. Unlock.
// The lock is held per pass, not for the process's lifetime, so any replica can run
// the next pass. If the lock connection dies mid-pass, a second pass may overlap;
// that is harmless (jobId dedup, conditional SQL functions).
import { fileURLToPath } from 'node:url';
import type { JobState } from 'bullmq';
import pg from 'pg';
import promClient from 'prom-client';
import { config } from '../shared/config.js';
import type { Config } from '../shared/config.js';
import { createSubmissionQueue, enqueueSubmission } from '../shared/queue.js';
import type { SubmissionQueue } from '../shared/queue.js';
import { initMetrics, reconcilerMetrics, registry, startMetricsServer } from '../shared/metrics.js';
import { describeRedis } from '../shared/redis.js';
import { getLogger } from '../shared/logger.js';

const log = getLogger('reconciler');

export type JobLookup = JobState | 'unknown';
export type Decision = 'fail' | 'skip' | 'readd' | 'add';

/** The §3.9 decision table, for one stale row. */
export function decide(attempts: number, job: JobLookup, maxAttempts: number): Decision {
  // Poison submission (crashes workers every time): give up instead of looping.
  if (attempts >= maxAttempts) return 'fail';
  switch (job) {
    // Already queued (a backlog) or running: leave it alone.
    case 'waiting':
    case 'delayed':
    case 'prioritized':
    case 'waiting-children':
    case 'active':
      return 'skip';
    // A finished job still holds the jobId, and BullMQ silently ignores an add with
    // that id: remove it first. (A row still non-terminal behind a finished job means
    // the job's Postgres write was lost, e.g. mark_failed failed with the DB down.)
    case 'completed':
    case 'failed':
      return 'readd';
    case 'unknown':
      return 'add';
  }
}

type StaleRow = { id: string; status: 'PENDING' | 'RUNNING'; attempts: number };

export type PassSummary = {
  locked: boolean;
  stale: number;
  added: number;
  readded: number;
  failed: number;
  skipped: number;
  errors: number;
};

const QUEUED_STATES: ReadonlySet<JobLookup> = new Set(['waiting', 'delayed', 'prioritized', 'waiting-children']);

/**
 * One reconciler pass. `client` is a dedicated connection (session-level advisory
 * locks belong to their connection); every query of the pass runs on it.
 */
export async function reconcileOnce(
  client: pg.Client,
  queue: SubmissionQueue,
  cfg: Config = config,
): Promise<PassSummary> {
  const summary: PassSummary = { locked: false, stale: 0, added: 0, readded: 0, failed: 0, skipped: 0, errors: 0 };
  const lock = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [cfg.reconcilerLockKey]);
  if (!lock.rows[0]?.ok) return summary;
  summary.locked = true;

  try {
    const { rows } = await client.query<StaleRow>(
      'SELECT id, status, attempts FROM find_stale_submissions($1, $2, $3)',
      [cfg.reconcilerPendingAgeSeconds, cfg.reconcilerGraceSeconds, cfg.reconcilerBatchSize],
    );
    summary.stale = rows.length;

    for (const row of rows) {
      try {
        const job = await queue.getJobState(row.id);
        const decision = decide(row.attempts, job, cfg.reconcilerMaxAttempts);
        switch (decision) {
          case 'skip':
            summary.skipped++;
            break;
          case 'add':
            await enqueueSubmission(queue, row.id);
            summary.added++;
            reconcilerMetrics().requeues.inc({ reason: 'added' });
            log.info({ submissionId: row.id, status: row.status, attempts: row.attempts }, 'no job: re-queued');
            break;
          case 'readd':
            await queue.remove(row.id);
            await enqueueSubmission(queue, row.id);
            summary.readded++;
            reconcilerMetrics().requeues.inc({ reason: 'readded' });
            log.info({ submissionId: row.id, status: row.status, attempts: row.attempts, job }, 'finished job: removed and re-queued');
            break;
          case 'fail': {
            const reason = `gave up after ${row.attempts} attempts (reconciler)`;
            const { rows: r } = await client.query<{ ok: boolean }>(
              'SELECT fail_stale_submission($1, $2, $3, $4) AS ok',
              [row.id, reason, cfg.reconcilerPendingAgeSeconds, cfg.reconcilerGraceSeconds],
            );
            if (!r[0]?.ok) {
              // Changed since we read it (claimed or committed): not ours to fail.
              summary.skipped++;
              break;
            }
            // Drop a still-queued job so no worker claims the FAILED row again. An
            // active job keeps running (a late commit may still move it to DONE); a
            // failed job stays in the DLQ.
            if (QUEUED_STATES.has(job)) await queue.remove(row.id);
            summary.failed++;
            reconcilerMetrics().gaveUp.inc();
            log.error({ submissionId: row.id, attempts: row.attempts, reason }, 'ALERT: marked FAILED/SYSTEM_ERROR');
            break;
          }
        }
      } catch (err) {
        // One row's Redis or DB error must not stop the pass; the next pass retries it.
        summary.errors++;
        log.error({ submissionId: row.id, err: (err as Error).message }, 'row failed, retried next pass');
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [cfg.reconcilerLockKey]);
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Outbox cleanup (ARCHITECTURE.md §3.8)

/**
 * Deletes event_outbox rows older than OUTBOX_RETENTION_DAYS, in batches so no single
 * DELETE holds a long transaction. Debezium read them from the WAL long ago, and the
 * publication publishes inserts only, so the deletes never reach Kafka. Idempotent:
 * reconciler replicas may all run it. Returns the number of rows deleted.
 */
export async function cleanupOutbox(client: pg.Client | pg.Pool, cfg: Config = config): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await client.query(
      `DELETE FROM event_outbox WHERE id IN (
         SELECT id FROM event_outbox
          WHERE created_at < now() - make_interval(days => $1)
          LIMIT $2)`,
      [cfg.outboxRetentionDays, cfg.outboxCleanupBatchSize],
    );
    total += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < cfg.outboxCleanupBatchSize) return total;
  }
}

// ---------------------------------------------------------------------------
// Gauges read at scrape time (ARCHITECTURE.md §3.11): Postgres and BullMQ state that
// no single worker sees. Every reconciler replica reports the same values, so
// dashboards take max() over replicas.

/** Seconds since the oldest PENDING submission was saved (0 when none). */
export async function oldestPendingAgeSeconds(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ age: number | null }>(
    `SELECT extract(epoch FROM now() - min(created_at))::float8 AS age FROM submission_log WHERE status = 'PENDING'`,
  );
  return rows[0]?.age ?? 0;
}

function registerStateGauges(queue: SubmissionQueue, pool: pg.Pool): void {
  new promClient.Gauge({
    name: 'oldest_pending_age_seconds',
    help: 'Age of the oldest PENDING submission (0 when none): grows when nothing picks work up',
    registers: [registry],
    async collect() {
      this.set(await oldestPendingAgeSeconds(pool));
    },
  });
  new promClient.Gauge({
    name: 'submissions_by_status',
    help: 'submission_log rows by status',
    labelNames: ['status'] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ status: string; n: number }>(
        'SELECT status, count(*)::int AS n FROM submission_log GROUP BY status',
      );
      this.reset();
      for (const r of rows) this.set({ status: r.status }, r.n);
    },
  });
  // queue_jobs{state="waiting"} is the queue depth; state="failed" is the DLQ.
  new promClient.Gauge({
    name: 'queue_jobs',
    help: 'BullMQ jobs by state (waiting = queue depth, failed = dead-letter queue)',
    labelNames: ['state'] as const,
    registers: [registry],
    async collect() {
      const counts = await queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed');
      for (const [state, n] of Object.entries(counts)) this.set({ state }, n);
    },
  });
}

// ---------------------------------------------------------------------------
// Service loop

async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  // An error on an idle dedicated client: drop it; the next pass reconnects.
  client.on('error', (err) => log.error(`db connection error: ${err.message}`));
  await client.connect();
  return client;
}

async function main(): Promise<void> {
  const queue = createSubmissionQueue();
  initMetrics('reconciler');
  // Scrapes use their own small pool, never the lock connection.
  const statePool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  statePool.on('error', (err) => log.error(`metrics db error: ${err.message}`));
  registerStateGauges(queue, statePool);
  reconcilerMetrics(); // registers the counters (at 0) before the first scrape
  const metricsServer = startMetricsServer(config.metricsPort);
  let client: pg.Client | null = null;
  let stopping = false;
  let wake: (() => void) | null = null;

  const stop = (signal: string) => {
    log.info(`${signal} received, stopping after this pass`);
    stopping = true;
    wake?.();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  log.info(
    `every ${config.reconcilerIntervalSeconds}s: PENDING older than ${config.reconcilerPendingAgeSeconds}s, ` +
    `RUNNING past lease + ${config.reconcilerGraceSeconds}s, give up at ${config.reconcilerMaxAttempts} attempts; ` +
    `redis: ${describeRedis()}`,
  );

  // First cleanup at start-up, then every OUTBOX_CLEANUP_INTERVAL_SECONDS.
  let nextCleanup = 0;

  while (!stopping) {
    try {
      client ??= await connect();
      if (Date.now() >= nextCleanup) {
        const deleted = await cleanupOutbox(client);
        reconcilerMetrics().outboxDeleted.inc(deleted);
        nextCleanup = Date.now() + config.outboxCleanupIntervalSeconds * 1000;
        log.info(`outbox cleanup: deleted ${deleted} event(s) older than ${config.outboxRetentionDays} days`);
      }
      const s = await reconcileOnce(client, queue);
      reconcilerMetrics().passes.inc({ result: s.locked ? 'locked' : 'skipped' });
      if (!s.locked) {
        log.info('another reconciler holds the lock, skipping this pass');
      } else if (s.stale > 0) {
        log.info(
          `pass: stale=${s.stale} added=${s.added} readded=${s.readded} ` +
          `failed=${s.failed} skipped=${s.skipped} errors=${s.errors}`,
        );
      }
    } catch (err) {
      reconcilerMetrics().passes.inc({ result: 'error' });
      log.error(`pass failed: ${(err as Error).message}`);
      // The connection (and with it the lock) may be gone: start fresh next time.
      await client?.end().catch(() => undefined);
      client = null;
    }
    if (stopping) break;
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, config.reconcilerIntervalSeconds * 1000);
    });
    wake = null;
  }

  metricsServer.close();
  await queue.close();
  await statePool.end().catch(() => undefined);
  await client?.end().catch(() => undefined);
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main();
}
