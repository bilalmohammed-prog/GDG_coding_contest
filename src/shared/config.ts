// Every setting the services read, from env vars with local-dev defaults.
// Nothing else in the codebase should read process.env directly.

type Env = Record<string, string | undefined>;

function str(env: Env, name: string, fallback: string): string {
  const value = env[name];
  return value === undefined || value === '' ? fallback : value;
}

function int(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Config: ${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

function fraction(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Config: ${name} must be a number from 0 to 1, got "${raw}"`);
  }
  return value;
}

function flag(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new Error(`Config: ${name} must be 0/1/true/false, got "${raw}"`);
}

// "host:port,host:port" -> [{ host, port }]. Empty -> [] (connect to REDIS_URL directly).
function hostList(env: Env, name: string): { host: string; port: number }[] {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return [];
  return raw.split(',').map((entry) => {
    const [host, portText] = entry.trim().split(':');
    const port = Number(portText);
    if (!host || !Number.isInteger(port) || port <= 0) {
      throw new Error(`Config: ${name} must be "host:port[,host:port…]", got "${raw}"`);
    }
    return { host, port };
  });
}

// "a,b,c" -> ["a", "b", "c"].
function list(env: Env, name: string, fallback: string): string[] {
  const items = str(env, name, fallback).split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (items.length === 0) throw new Error(`Config: ${name} must not be empty`);
  return items;
}

export function loadConfig(env: Env = process.env) {
  return {
    port: int(env, 'PORT', 3000),
    databaseUrl: str(env, 'DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/judge'),
    dbPoolMax: int(env, 'DB_POOL_MAX', 10),
    // Direct Redis connection, used when REDIS_SENTINELS is empty (host-side dev and tests).
    redisUrl: str(env, 'REDIS_URL', 'redis://localhost:6379'),
    // Sentinel mode (ARCHITECTURE.md §3.5): ask these Sentinels for the current primary.
    redisSentinels: hostList(env, 'REDIS_SENTINELS'),
    redisSentinelName: str(env, 'REDIS_SENTINEL_NAME', 'judge-primary'),
    queueName: str(env, 'QUEUE_NAME', 'code-submissions'),

    // Proxy hops to trust for the client address (Express `trust proxy`): 1 behind
    // Nginx, 0 when the API is reached directly.
    trustProxy: int(env, 'TRUST_PROXY', 0),

    // API guards (ARCHITECTURE.md §3.2).
    maxCodeLength: int(env, 'MAX_CODE_LENGTH', 50_000),
    // BullMQ retry policy for infrastructure errors (verdicts are never retried).
    jobAttempts: int(env, 'JOB_ATTEMPTS', 5),
    jobBackoffMs: int(env, 'JOB_BACKOFF_MS', 5_000),
    // The API waits at most this long for the enqueue. If Redis is down or failing
    // over, the row is already saved: answer 202 and let the reconciler enqueue it.
    enqueueTimeoutMs: int(env, 'ENQUEUE_TIMEOUT_MS', 2_000),
    // DEV/TEST ONLY: fraction of submits whose enqueue the API skips on purpose, to
    // prove the reconciler recovers them. Must be 0 in production.
    faultSkipEnqueue: fraction(env, 'FAULT_SKIP_ENQUEUE', 0),

    // Distributed rate limiter on POST /api/submit (ARCHITECTURE.md §3.3). Token
    // buckets in Redis: `*_PER_MIN` is the refill rate, `*_BURST` the bucket size.
    // A per-minute rate of 0 turns that layer off. Load tests send every request from
    // one IP, so they raise RATE_LIMIT_IP_PER_MIN / RATE_LIMIT_IP_BURST.
    rateLimitUserPerMin: int(env, 'RATE_LIMIT_USER_PER_MIN', 5),
    rateLimitUserBurst: int(env, 'RATE_LIMIT_USER_BURST', 3),
    rateLimitIpPerMin: int(env, 'RATE_LIMIT_IP_PER_MIN', 30),
    rateLimitIpBurst: int(env, 'RATE_LIMIT_IP_BURST', 30),
    // Longest a limiter Redis call (or the queue-depth read) may take before failing
    // open (buckets) or counting as a failed read (depth).
    rateLimitTimeoutMs: int(env, 'RATE_LIMIT_TIMEOUT_MS', 100),
    // Global backpressure: new submits get 503 while the BullMQ waiting count is at or
    // above this. 0 turns it off.
    queueMaxWaiting: int(env, 'QUEUE_MAX_WAITING', 1000),
    // The waiting count is read at most this often, not per request.
    queueDepthCacheMs: int(env, 'QUEUE_DEPTH_CACHE_MS', 1000),
    // If Redis can't be read, the last known count is trusted for this long (longer than
    // a Sentinel failover, ~6 s), then the global layer fails closed.
    queueDepthStaleMs: int(env, 'QUEUE_DEPTH_STALE_MS', 10_000),
    backpressureRetryAfterSeconds: int(env, 'BACKPRESSURE_RETRY_AFTER_SECONDS', 5),

    // Sandboxes per worker. All workers' sandboxes on one machine must not exceed its
    // physical cores (src/worker/capacity.ts): 4 lets one worker start on a 4-core node.
    workerConcurrency: int(env, 'WORKER_CONCURRENCY', 4),
    // Physical cores of this machine for that check; 0 = detect from /proc/cpuinfo.
    nodePhysicalCores: int(env, 'NODE_PHYSICAL_CORES', 0),
    // On Kubernetes (Phase 6), the capacity check counts worker pods instead of compose
    // containers. POD_NAME, POD_NAMESPACE and NODE_NAME come from the downward API
    // (k8s/worker.yaml); without POD_NAME the compose rules apply.
    // Build/deploy version shown in every log line and in the pod's `version` label
    // (scripts/k8s-up.sh sets it to the image tag), so a rollout shows old and new apart.
    appVersion: str(env, 'APP_VERSION', 'dev'),
    podName: str(env, 'POD_NAME', ''),
    podNamespace: str(env, 'POD_NAMESPACE', 'default'),
    nodeName: str(env, 'NODE_NAME', ''),
    workerPodSelector: str(env, 'WORKER_POD_SELECTOR', 'app=judge-worker'),
    // BENCHMARKS ONLY: start even with more sandboxes than physical cores (logs a
    // warning). Verdicts near the time limit then depend on load.
    allowCpuOversubscription: flag(env, 'ALLOW_CPU_OVERSUBSCRIPTION', false),
    // Claim lease. Must exceed the worst-case judge time (container timeout +
    // start-up), or slow jobs get taken over (CLAUDE.md invariant #5).
    leaseSeconds: int(env, 'LEASE_SECONDS', 90),
    // Fetch watchdog (src/worker/fetchWatchdog.ts): a worker with a free slot that has
    // started no job for this long while jobs wait in the queue restarts itself.
    // 0 disables it.
    fetchStallSeconds: int(env, 'FETCH_STALL_SECONDS', 30),
    // Per-test-case CPU time limit, enforced inside the sandbox (driver.py.ts).
    // 1500 ms of CPU = the old 3 s wall-clock limit at --cpus=0.5 on an idle machine
    // (measured: 3.0 s wall gives 1.51 s CPU), minus the dependence on load.
    testCpuLimitMs: int(env, 'TEST_CPU_LIMIT_MS', 1500),
    // Per-test wall-clock backstop for code that sleeps or blocks. Must stay well above
    // TEST_CPU_LIMIT_MS / the sandbox CPU share (0.5), or it decides CPU-bound verdicts
    // and brings back the load dependence: 2 x 1500 / 0.5 = 6000.
    testWallLimitMs: int(env, 'TEST_WALL_LIMIT_MS', 6000),
    // Whole-container limit enforced by `timeout` around the driver.
    containerTimeoutSeconds: int(env, 'CONTAINER_TIMEOUT_SECONDS', 30),
    // Must be the same absolute path on the host and in the worker container,
    // because sandbox `-v` paths are resolved by the host's Docker daemon.
    jobDir: str(env, 'JOB_DIR', '/tmp/judge-jobs'),
    judgeImage: str(env, 'JUDGE_IMAGE', 'contest-judge'),
    // Expected image ID (sha256:…) of judgeImage. When set, a worker whose local image
    // differs refuses to start: opcode counts depend on the exact interpreter build.
    judgeImageId: str(env, 'JUDGE_IMAGE_ID', ''),
    // LOCAL BENCHMARKS ONLY: pin sandboxes to these CPUs (--cpuset-cpus), e.g. one
    // performance core per sandbox on a hybrid laptop, for reproducible verdicts near
    // the limit. Empty in production: nodes are assumed identical.
    sandboxCpuset: str(env, 'SANDBOX_CPUSET', ''),

    // Reconciler (ARCHITECTURE.md §3.9): how often it runs, when a row counts as stale,
    // and when it gives up on a submission.
    reconcilerIntervalSeconds: int(env, 'RECONCILER_INTERVAL_SECONDS', 30),
    // A PENDING row this old is checked against BullMQ (job missing -> re-add).
    reconcilerPendingAgeSeconds: int(env, 'RECONCILER_PENDING_AGE_SECONDS', 120),
    // A RUNNING row is checked once its lease expired this long ago.
    reconcilerGraceSeconds: int(env, 'RECONCILER_GRACE_SECONDS', 30),
    // Claims (attempts) after which a stale row is marked FAILED / SYSTEM_ERROR
    // instead of re-queued: stops a poison submission looping forever.
    reconcilerMaxAttempts: int(env, 'RECONCILER_MAX_ATTEMPTS', 5),
    reconcilerBatchSize: int(env, 'RECONCILER_BATCH_SIZE', 500),
    // pg_try_advisory_lock key: one reconciler pass at a time across all replicas.
    reconcilerLockKey: int(env, 'RECONCILER_LOCK_KEY', 4_242_001),

    // Outbox cleanup (ARCHITECTURE.md §3.8), run by the reconciler service: event_outbox
    // rows older than this are deleted. Debezium read them from the WAL long before.
    outboxRetentionDays: int(env, 'OUTBOX_RETENTION_DAYS', 7),
    outboxCleanupIntervalSeconds: int(env, 'OUTBOX_CLEANUP_INTERVAL_SECONDS', 86_400),
    // Rows per DELETE, so one cleanup never holds a long transaction.
    outboxCleanupBatchSize: int(env, 'OUTBOX_CLEANUP_BATCH_SIZE', 5_000),

    // Event pipeline (ARCHITECTURE.md §3.7, §3.10). Brokers as "host:port,…": inside
    // compose kafka:9092; from the host the HOST listener (KAFKA_HOST_PORT, 9094).
    kafkaBrokers: list(env, 'KAFKA_BROKERS', 'localhost:9094'),
    kafkaTopic: str(env, 'KAFKA_TOPIC', 'submission.judged'),
    leaderboardGroup: str(env, 'LEADERBOARD_GROUP', 'leaderboard'),
    analyticsGroup: str(env, 'ANALYTICS_GROUP', 'analytics'),
    // HTTP + WebSocket port of the leaderboard service (page and live updates).
    leaderboardPort: int(env, 'LEADERBOARD_PORT', 3001),
    // Entries per problem sent to browsers (snapshot on connect and after changes).
    leaderboardTopN: int(env, 'LEADERBOARD_TOP_N', 50),
    // Redis pub/sub channel: consumers announce changed problems, every WebSocket
    // server (any replica) pushes fresh snapshots.
    leaderboardChannel: str(env, 'LEADERBOARD_CHANNEL', 'leaderboard-updates'),
    // At most one snapshot per problem per this many ms to each browser.
    leaderboardPushIntervalMs: int(env, 'LEADERBOARD_PUSH_INTERVAL_MS', 250),

    // Observability (ARCHITECTURE.md §3.11). GET /metrics port of services without an
    // HTTP server of their own (worker, reconciler, analytics). The API and the
    // leaderboard serve /metrics on PORT / LEADERBOARD_PORT.
    metricsPort: int(env, 'METRICS_PORT', 9100),
    // Service name on logs and traces (compose sets one per service).
    serviceName: str(env, 'OTEL_SERVICE_NAME', 'judge'),
    // OTLP/HTTP endpoint of the trace collector (Jaeger), e.g. http://jaeger:4318.
    // Empty: tracing is off (host-side dev and tests); spans are no-ops.
    otelEndpoint: str(env, 'OTEL_EXPORTER_OTLP_ENDPOINT', ''),
    // pino level: trace, debug, info, warn, error, fatal, silent.
    logLevel: str(env, 'LOG_LEVEL', 'info'),

    // Relative paths resolve against the working directory (the repo root, or /app in the image).
    migrationsDir: str(env, 'MIGRATIONS_DIR', 'migrations'),
    // Static pages (web/leaderboard.html), served by the leaderboard service.
    webDir: str(env, 'WEB_DIR', 'web'),
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config: Config = loadConfig();
