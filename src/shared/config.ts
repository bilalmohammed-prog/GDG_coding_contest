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

export function loadConfig(env: Env = process.env) {
  return {
    port: int(env, 'PORT', 3000),
    databaseUrl: str(env, 'DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/judge'),
    dbPoolMax: int(env, 'DB_POOL_MAX', 10),
    redisUrl: str(env, 'REDIS_URL', 'redis://localhost:6379'),
    queueName: str(env, 'QUEUE_NAME', 'code-submissions'),

    // API guards (ARCHITECTURE.md §3.2).
    maxCodeLength: int(env, 'MAX_CODE_LENGTH', 50_000),
    // BullMQ retry policy for infrastructure errors (verdicts are never retried).
    jobAttempts: int(env, 'JOB_ATTEMPTS', 5),
    jobBackoffMs: int(env, 'JOB_BACKOFF_MS', 5_000),

    workerConcurrency: int(env, 'WORKER_CONCURRENCY', 10),
    // Claim lease. Must exceed the worst-case judge time (container timeout +
    // start-up), or slow jobs get taken over (CLAUDE.md invariant #5).
    leaseSeconds: int(env, 'LEASE_SECONDS', 90),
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

    // Relative paths resolve against the working directory (the repo root, or /app in the image).
    migrationsDir: str(env, 'MIGRATIONS_DIR', 'migrations'),
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config: Config = loadConfig();
