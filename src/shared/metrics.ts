// Prometheus metrics (ARCHITECTURE.md §3.11, DEMO.md §A.2), one registry per process.
//
// Every service exposes GET /metrics: the API and the leaderboard on their own HTTP
// port, the worker, reconciler and analytics consumer on METRICS_PORT
// (startMetricsServer). Prometheus finds every replica through Docker service
// discovery and adds a `replica` label (container name, e.g. judge-worker-2), so the
// metrics themselves carry only a `service` label.
//
// Metric objects are created lazily by the service that owns them (metrics.worker(),
// …), so a process registers only its own metrics, and tests can build a fresh
// registry per case.
import http from 'node:http';
import client from 'prom-client';
import type { Registry } from 'prom-client';

export const registry: Registry = new client.Registry();

let initialised = false;

/** Default process metrics plus a `service` label on everything. Call once at start-up. */
export function initMetrics(service: string, reg: Registry = registry): void {
  if (reg === registry && initialised) return;
  reg.setDefaultLabels({ service });
  client.collectDefaultMetrics({ register: reg });
  if (reg === registry) initialised = true;
}

// Time to verdict spans queueing plus judging: seconds to minutes under load.
const VERDICT_BUCKETS = [0.5, 1, 2, 3, 5, 8, 13, 20, 30, 45, 60, 90, 120, 180, 300];
// One sandbox run (start-up + all test cases).
const JUDGE_BUCKETS = [0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 10, 15, 20, 30];
// HTTP handlers and the event path: milliseconds to seconds.
const FAST_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];

// A labelled series only exists after its first increment, and increase() can't see
// that first step (it has no earlier sample). Known label values start at 0 instead.
function zero<L extends string>(counter: client.Counter<L>, values: readonly Partial<Record<L, string>>[]): void {
  for (const labels of values) counter.inc(labels, 0);
}

function once<T>(make: (reg: Registry) => T): (reg?: Registry) => T {
  const cache = new WeakMap<Registry, T>();
  return (reg = registry) => {
    let value = cache.get(reg);
    if (value === undefined) cache.set(reg, (value = make(reg)));
    return value;
  };
}

export const apiMetrics = once((reg) => withZeros({
  requests: new client.Counter({
    name: 'api_requests_total',
    help: 'HTTP requests answered, by route and status code',
    labelNames: ['method', 'route', 'status'] as const,
    registers: [reg],
  }),
  requestDuration: new client.Histogram({
    name: 'api_request_duration_seconds',
    help: 'HTTP request handling time',
    labelNames: ['method', 'route'] as const,
    buckets: FAST_BUCKETS,
    registers: [reg],
  }),
  rejections: new client.Counter({
    name: 'rate_limit_rejections_total',
    help: 'Submits refused by the limiter: layer ip/user (429) or backpressure (503)',
    labelNames: ['layer'] as const,
    registers: [reg],
  }),
  enqueueFailures: new client.Counter({
    name: 'api_enqueue_failures_total',
    help: 'Submits saved but not enqueued (Redis down or slow); the reconciler enqueues them',
    registers: [reg],
  }),
}, (m) => zero(m.rejections, [{ layer: 'ip' }, { layer: 'user' }, { layer: 'backpressure' }])));

export const workerMetrics = once((reg) => ({
  jobs: new client.Counter({
    name: 'judge_jobs_completed_total',
    help: 'Jobs finished by this worker: outcome committed / duplicate / skipped, with the verdict',
    labelNames: ['outcome', 'verdict'] as const,
    registers: [reg],
  }),
  judgeDuration: new client.Histogram({
    name: 'judge_duration_seconds',
    help: 'One sandbox run: container start-up plus every test case',
    buckets: JUDGE_BUCKETS,
    registers: [reg],
  }),
  timeToVerdict: new client.Histogram({
    name: 'time_to_verdict_seconds',
    help: 'Submission saved to verdict committed (queue wait + judging), committed runs only',
    buckets: VERDICT_BUCKETS,
    registers: [reg],
  }),
  duplicateCommits: new client.Counter({
    name: 'commit_duplicates_total',
    help: 'commit_result returned false: the submission was already DONE (duplicate run absorbed)',
    registers: [reg],
  }),
  leaseTakeovers: new client.Counter({
    name: 'lease_takeovers_total',
    help: "Claims that took over another worker's expired lease",
    registers: [reg],
  }),
  infraErrors: new client.Counter({
    name: 'judge_infra_errors_total',
    help: 'Attempts that failed on infrastructure (lease released, BullMQ retries)',
    labelNames: ['kind'] as const,
    registers: [reg],
  }),
  deadLettered: new client.Counter({
    name: 'judge_jobs_dead_lettered_total',
    help: 'Jobs that used up their attempts and were marked FAILED / SYSTEM_ERROR',
    registers: [reg],
  }),
  active: new client.Gauge({
    name: 'judge_active_jobs',
    help: 'Jobs this worker is processing now',
    registers: [reg],
  }),
  concurrency: new client.Gauge({
    name: 'judge_worker_concurrency',
    help: 'Sandboxes this worker may run at once (WORKER_CONCURRENCY)',
    registers: [reg],
  }),
}));

export const reconcilerMetrics = once((reg) => withZeros({
  requeues: new client.Counter({
    name: 'reconciler_requeues_total',
    help: 'Stale submissions put back on the queue: reason added (no job) or readded (finished job)',
    labelNames: ['reason'] as const,
    registers: [reg],
  }),
  gaveUp: new client.Counter({
    name: 'reconciler_failed_total',
    help: 'Stale submissions marked FAILED after the attempts cap',
    registers: [reg],
  }),
  passes: new client.Counter({
    name: 'reconciler_passes_total',
    help: 'Reconciler passes: result locked (ran), skipped (another replica held the lock) or error',
    labelNames: ['result'] as const,
    registers: [reg],
  }),
  outboxDeleted: new client.Counter({
    name: 'outbox_cleanup_deleted_total',
    help: 'event_outbox rows deleted by the retention cleanup',
    registers: [reg],
  }),
}, (m) => {
  zero(m.requeues, [{ reason: 'added' }, { reason: 'readded' }]);
  zero(m.passes, [{ result: 'locked' }, { result: 'skipped' }, { result: 'error' }]);
}));

export const eventMetrics = once((reg) => ({
  events: new client.Counter({
    name: 'consumer_events_total',
    help: 'submission.judged events processed: result applied / counted / duplicate / invalid',
    labelNames: ['group', 'result'] as const,
    registers: [reg],
  }),
  commitToApply: new client.Histogram({
    name: 'consumer_commit_to_apply_seconds',
    help: 'judgedAt (commit_result) to the event being applied by this consumer',
    labelNames: ['group'] as const,
    buckets: [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 5, 10, 30, 60, 120, 300],
    registers: [reg],
  }),
}));

function withZeros<T>(metrics: T, init: (m: T) => void): T {
  init(metrics);
  return metrics;
}

/** Express-style handler body: the registry in Prometheus text format. */
export async function metricsText(reg: Registry = registry): Promise<{ contentType: string; body: string }> {
  return { contentType: reg.contentType, body: await reg.metrics() };
}

/** A bare HTTP server for services that have no HTTP port of their own. */
// `ready`, when given, also serves /ready: 200 while it returns true, 503 otherwise. The
// worker uses it as its Kubernetes readiness probe: ready only while it can take jobs.
export function startMetricsServer(port: number, reg: Registry = registry, ready?: () => boolean): http.Server {
  const server = http.createServer((req, res) => {
    if (ready && req.url === '/ready') {
      const ok = ready();
      res.writeHead(ok ? 200 : 503).end(ok ? 'ready\n' : 'not ready\n');
      return;
    }
    if (req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    metricsText(reg).then(
      ({ contentType, body }) => res.writeHead(200, { 'Content-Type': contentType }).end(body),
      (err: Error) => res.writeHead(500).end(err.message),
    );
  });
  server.listen(port);
  return server;
}
