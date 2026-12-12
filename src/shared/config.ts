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

    workerConcurrency: int(env, 'WORKER_CONCURRENCY', 10),
    // Per-test-case limit enforced inside the sandbox by SIGALRM.
    testTimeLimitSeconds: int(env, 'TEST_TIME_LIMIT_SECONDS', 3),
    // Whole-container limit enforced by `timeout` around the driver.
    containerTimeoutSeconds: int(env, 'CONTAINER_TIMEOUT_SECONDS', 30),
    // Must be the same absolute path on the host and in the worker container,
    // because sandbox `-v` paths are resolved by the host's Docker daemon.
    jobDir: str(env, 'JOB_DIR', '/tmp/judge-jobs'),
    judgeImage: str(env, 'JUDGE_IMAGE', 'contest-judge'),

    // Relative paths resolve against the working directory (the repo root, or /app in the image).
    migrationsDir: str(env, 'MIGRATIONS_DIR', 'migrations'),
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config: Config = loadConfig();
