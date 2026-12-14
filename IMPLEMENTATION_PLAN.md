# Implementation Plan — From the Current Judge to the Target Architecture

This is the task-by-task plan for moving the current project to the design in
[`ARCHITECTURE.md`](ARCHITECTURE.md), with the demo in [`DEMO.md`](DEMO.md) as the finish line.

**Rules for every phase:**
- **The system runs end to end at the end of every phase.** No phase leaves it half-migrated.
- **Each phase has exit criteria you can check.** A phase is done when its checks pass, not when its code is written.
- **Merge each phase as its own branch / PR** (`phase-0-foundations`, …) and tag it (`v0.1`, …), so the git history tells the story and you can show before/after numbers.
- **Measure before and after.** Phase 0 records the baseline; later phases report against it.

---

## Overview

| Phase | Goal | Main deliverables | Size |
|---|---|---|---|
| **0. Foundations** | Run today's judge fully locally | Docker Compose with Postgres + Redis, `pg` instead of `supabase-js`, containerised API and worker, migrations, tests, baseline numbers | M |
| **1. Correctness core** | Correct results even with duplicates and retries | `submission_log`, `claim_submission` / `commit_result`, retry vs. verdict split, CPU-time limits, idempotent submit | L |
| **2. Durability & recovery** | Nothing lost when Redis or a worker fails | Reconciler, Redis Sentinel, first chaos tests, `verify` script | M |
| **3. Horizontal scale & protection** | Many replicas, fair and protected | Nginx + API ×3 + worker ×N, distributed rate limiter, backpressure, scaling benchmark | M |
| **4. Event pipeline** | Live, replayable leaderboard | Kafka, Debezium outbox connector, leaderboard service + page, outbox cleanup | L |
| **5. Observability & demo** | Everything visible and provable | Prometheus, Grafana, OTel/Jaeger, structured logs, full chaos suite, demo mode | M |
| **6. Stretch** | Worker rollouts, autoscaling, a harder-to-cheat judge | Workers on local k3d with rolling updates and KEDA; out-of-process measurement (public URL and second machine deferred) | M |
| **7. Demo recording** | Show the finished system | Full `npm run demo` recording, 60–90 s GIF in the README | S |

Sizes are rough relative effort (S/M/L), not time estimates.

```
0 ──► 1 ──► 2 ──► 3 ──► 4 ──► 5 ──► 6 ──► 7
            │           ▲
            └───────────┘  (3 only needs 1–2; 4 only needs 1. If you want
                            the events work sooner, 4 can run in parallel with 2–3.)
```

**Why go local first (Phase 0) instead of fixing correctness first:** every later phase writes Postgres functions and service code. Doing that against Supabase RPC and then porting it to `pg` would mean building it twice.

---

## Target repo layout

The layout grows into this over the phases:

```
src/
  shared/        config.ts, db.ts (pg Pool), redis.ts (ioredis/Sentinel), logger.ts, metrics.ts, tracing.ts
  api/           server.ts, routes/submit.ts, routes/status.ts, rateLimit.ts, rateLimit.lua
  worker/        worker.ts, judge.ts (docker run + driver), driver.py.ts, errors.ts (InfraError, LeaseHeld)
  reconciler/    reconciler.ts
  leaderboard/   consumer.ts, ws.ts, rebuild.ts
  problems/      (unchanged)
migrations/      0001_submissions.sql, 0002_submission_log.sql, 0003_event_outbox.sql, 0004_functions.sql, …
infra/
  nginx/nginx.conf
  redis/         redis.conf, sentinel.conf
  kafka-connect/ judge-outbox.json, register-connector.sh
  prometheus/    prometheus.yml, alerts.yml
  grafana/       provisioning/, dashboards/judge.json
scripts/         verify.ts, chaos/*.sh, seed.ts
tests/           unit/, integration/
web/             leaderboard.html
docker-compose.yml
Dockerfile.app   (API, worker, reconciler, leaderboard: one Node image, different commands)
Dockerfile.judge
```

---

## Phase 0 — Foundations: run today's judge fully locally

**Goal:** the current behaviour, unchanged, but on local Postgres + Redis in Docker Compose, with no Supabase, Upstash, Vercel or PM2.

### Tasks

**0.1 Start clean**
- [x] Commit or stash the current uncommitted changes (`load_test.py`, `package.json`, `src/worker.ts`).
- [x] Create branch `phase-0-foundations`.
- [x] Add `tmp/` to `.gitignore`. The worker writes job files there, and it isn't ignored today.

**0.2 Compose with the data stores**
- [x] `docker-compose.yml` with `name: judge` and one network `judge-net`.
- [x] `postgres:16` service: `-c wal_level=logical -c max_slot_wal_keep_size=2GB` from day one (Debezium needs it in Phase 4), named volume, healthcheck.
- [x] `redis:7` service (single node for now): `--appendonly yes --appendfsync everysec --maxmemory-policy noeviction`, named volume.

**0.3 Replace Supabase with `pg`**
- [x] Add `pg` and `@types/pg`, plus a migration tool (`node-pg-migrate`, or plain SQL run by a small script).
- [x] `migrations/0001_submissions.sql`: today's `submissions` table, from `src/database.types.ts`, with `unique (user_id, problem_id)`.
- [x] `src/shared/db.ts`: a `pg.Pool` built from `DATABASE_URL`.
- [x] Port the worker's existing read-then-upsert block to `pg`, **keeping its current logic** (the race is fixed in Phase 1, not here).
- [x] Delete `src/supabase.ts` and `src/database.types.ts`.

**0.4 Containerise the services**
- [x] `src/shared/config.ts`: every setting from env with defaults (`DATABASE_URL`, `REDIS_URL`, `WORKER_CONCURRENCY`, `CONTAINER_TIMEOUT_SECONDS`, `JOB_DIR`, …). Replaces scattered constants and `dotenv` in each file.
- [x] `Dockerfile.app`: one Node image for every service, each started with a different command.
- [x] `api` and `worker` services in compose. The worker mounts `/var/run/docker.sock` and a job directory **at the same absolute path on host and container** (`/tmp/judge-jobs:/tmp/judge-jobs`). The worker writes job files to `JOB_DIR` instead of `../tmp`. See `DEMO.md` §A.4 for why.
- [x] `Dockerfile.judge`: remove `linux-perf` (unused since instruction counting moved to `sys.settrace`), and pin `python:3.10-slim` by digest.

**0.5 Remove the cloud setup**
- [x] Delete `vercel.json`, `patches/vercel_deployment.patch`, `start.sh`, and the `supabase/` folder.
- [x] `package.json`:
  - remove `@supabase/supabase-js`, `pm2` and `supabase`
  - move `typescript`, `@types/express` and `@types/node` back to `devDependencies` (they were moved for the Vercel build)
  - replace the `start` script with `docker compose up`
- [x] Point `load_test.py` at `http://localhost:8080` (or the API port), with the URL from an env var or flag.

**0.6 Tests and baseline**
- [x] Test runner (`vitest`):
  - unit tests for scoring and `answersMatch`
  - one integration test that submits a known-correct and a known-wrong solution to the running stack and checks the verdicts
- [x] Run `load_test.py` against the local stack. **Record the baseline:** throughput, p50/p95 time to verdict, error count.
- [x] Update `README.md`: how to run locally.

### Exit criteria
- `docker compose up` runs the judge with no cloud accounts or keys.
- Integration test passes; verdicts and scores match what the Supabase version produced.
- No `supabase`, `vercel` or `pm2` references left in code or `package.json`.
- Baseline numbers saved (e.g. `docs/benchmarks.md`).

---

## Phase 1 — Correctness core

**Goal:** results are correct even when submissions run concurrently, twice, or after retries. Still a single API and worker; correctness first, scale later.

### Tasks

**1.1 Schema** (`ARCHITECTURE.md` §3.4) (`submission_log.user_id` is `bigint` to match `submissions`; the lease length is a `claim_submission` parameter from `LEASE_SECONDS`.)
- [x] `0002_submission_log.sql`: the full table, including `idempotency_key`, `attempts`, `worker_id`, `lease_until`, `unique (user_id, idempotency_key)`, and the `(status, updated_at)` index.
- [x] `0003_event_outbox.sql`: Debezium-shaped columns (`aggregatetype`, `aggregateid`, `type`, `payload`). It's created now so `commit_result` has its final shape. Rows pile up harmlessly until Phase 4 reads them.
- [x] `0004_functions.sql`: `claim_submission`, `commit_result`, `release_submission`, `mark_failed` (§3.6).

**1.2 API: save before enqueue** (§3.2)
- [x] `POST /api/submit`:
  - require an `Idempotency-Key` header
  - `insert … on conflict (user_id, idempotency_key) do nothing returning id`, falling back to selecting the existing row
  - then `queue.add('eval-job', { submissionId }, { jobId: submissionId, attempts: 5, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: { age: 3600 }, removeOnFail: { age: 86400 } })`
  - return `202`. If the enqueue fails, still return `202`, because the reconciler (Phase 2) recovers it.
- [x] Job data carries only `submissionId`; the worker loads the code from Postgres, so the job is small and Postgres stays the source of truth.
- [x] `GET /api/submission/:id` reads `submission_log`, not BullMQ. This also removes today's "completed before returnvalue" workaround in `src/index.ts`.
- [x] Guards: `express.json({ limit: '64kb' })` and a maximum code length.

**1.3 Worker: claim → judge → commit** (§3.6)
- [x] Split `src/worker.ts` into `worker.ts` (BullMQ wiring), `judge.ts` (docker run + parse + score) and `driver.py.ts` (script builder). `judge.ts` becomes a pure function of `(code, problem)` → result, so it's unit-testable.
- [x] Claim handling:
  - `CLAIMED` → judge
  - `DONE` → return without work
  - `RUNNING` → throw `LeaseHeld`
- [x] Commit via `select commit_result(…)`. Log when it returns `false` (duplicate run).
- [x] **Retry vs. verdict split:** an `InfraError` class for Docker daemon, DB and disk failures. On `InfraError`, call `release_submission` then rethrow. Contestant failures (wrong answer, TLE, runtime error, sandbox crash) are verdicts and get committed.
- [x] `worker.on('failed')` on the final attempt → `mark_failed(id, 'SYSTEM_ERROR', reason)`.
- [x] Worker options: `maxStalledCount: 2`. Use `hostname:pid` as `worker_id` (one name per worker process).
- [x] Graceful shutdown: `SIGTERM` → `await worker.close()`.

**1.4 Deterministic judging** (§3.6 rule 4)
- [x] Per-test time limit uses CPU time (as built in Phase 1; since Phase 6 the limits are set on a child process per test and measured from outside it, `ARCHITECTURE.md` §3.6 rule 4): `ITIMER_PROF` at 1.2× the limit as the stop, the `getrusage` CPU delta against the exact limit as the verdict, `RLIMIT_CPU` as the whole-run cap, `RLIMIT_NPROC = 0` with a non-root sandbox user to block fork, a 6 s per-test wall limit for code that sleeps; replacing `signal.alarm`. Verdicts are the same on identical nodes (CPU time varies with core speed); `SANDBOX_CPUSET` pins sandboxes for local benchmarks only. Keep the outer container `timeout` as the wall-clock backstop. (Phase 0 parity run already caught a load-dependent TLE: `docs/benchmarks.md`, Phase 0 parity, note 1.)
- [x] Judge image pinned by digest (done in 0.4); record the digest in config (`JUDGE_IMAGE_ID`, checked at worker start-up).

**1.5 Tests**
- [x] **Concurrency test:** fire 50 submissions for the same user with different scores in parallel. The final `submissions` row must equal the best one. (Done at the `commit_result` level in `tests/integration/db.test.ts`, which controls the scores exactly; the load runs cover it end to end through `verify`.)
- [x] **Duplicate test:** call `commit_result` twice for one submission. Expect `true` then `false`, one outbox row, and an unchanged best score.
- [x] **Lease test:** claim, then claim again (expect `RUNNING`); after the lease expires, claim succeeds.
- [x] **Idempotency test:** the same `Idempotency-Key` twice returns one `submissionId`.
- [x] `load_test.py` sends an `Idempotency-Key` per submission and polls the new status endpoint.

**1.6 Verification tooling** (§8)
- [x] `scripts/verify.ts` v1 (`npm run verify`): no non-terminal rows, every best score equals the maximum recomputed from `DONE` rows, exactly one outbox row per `DONE` row and none otherwise.
- [x] `scripts/bench-db.ts`: p50/p95 of the `submission_log` insert and of `commit_result`, idle and under load.

### Exit criteria
- All tests above pass.
- `scripts/verify.ts` v1 passes after a load run: no non-terminal rows, best scores match the recomputed maximum, one outbox row per `DONE`.
- Load-test numbers recorded; compare with the Phase 0 baseline, where the extra insert should be a small cost.

---

## Phase 2 — Durability & recovery

**Goal:** no submission is lost when Redis, a worker or the API fails partway.

### Tasks

**2.1 Reconciler** (§3.9)
- [x] `src/reconciler/reconciler.ts`, its own compose service:
  - a **dedicated** `pg.Client` (not the pool) holding `pg_try_advisory_lock` (per pass, released at the end)
  - query stale `PENDING` rows and expired `RUNNING` rows (`0005_reconciler.sql`: `find_stale_submissions`)
  - apply the decision table: attempts cap → `FAILED`/`SYSTEM_ERROR` (`fail_stale_submission`, only if still stale); job waiting/active → skip; job completed/failed → `remove()` then re-add; job missing → add
- [x] Interval, `PENDING` age, lease grace period and attempts cap come from config.
- [x] API enqueue bounded by `ENQUEUE_TIMEOUT_MS` on a fail-fast Redis connection, so a Redis outage still answers `202` instead of hanging (§4.1). Found while planning this phase.
- [x] Tests: `tests/unit/reconciler.test.ts` (decision table), `tests/integration/reconciler.test.ts` (every row of the table against real Postgres + Redis, conditional give-up, lock exclusion).

**2.2 Redis Sentinel** (§3.5)
- [x] Compose: `redis-primary`, `redis-replica-1/2` (`replicaof`), `sentinel-1/2/3` (quorum 2), config files in `infra/redis/`.
- [x] `src/shared/redis.ts`: ioredis in Sentinel mode (`sentinels: [...]`, `name: 'judge-primary'`, `failoverDetector`), used by the BullMQ queue and workers. `maxRetriesPerRequest: null` for workers (blocking commands), `1` for producers (API, reconciler) so an outage fails fast.

**2.3 Fault injection and first chaos tests**
- [x] An env flag `FAULT_SKIP_ENQUEUE=0.1` that makes the API skip the enqueue 10% of the time, to prove the reconciler catches it. Dev and test only.
- [x] `scripts/chaos/kill-worker.sh`, `scripts/chaos/kill-redis-primary.sh` (both print the measured recovery / failover time).
- [x] `scripts/verify.ts` v2: adds an "attempts > 1" count, i.e. duplicates that were absorbed.

### Exit criteria
- With `FAULT_SKIP_ENQUEUE` on, every submission still reaches `DONE`.
- Killing a worker mid-run, and killing the Redis primary mid-run, both end with `verify` passing and 0 lost.
- Sentinel failover visible in the logs (`+switch-master`).

---

## Phase 3 — Horizontal scale & protection

**Goal:** many API and worker replicas sharing the work, with fair rate limits and explicit backpressure.

### Tasks

**3.1 Replicas behind Nginx**
- [x] `infra/nginx/nginx.conf`: requests spread over the `api` replicas (Docker DNS, upstream name in a variable so it is resolved at request time: scaling and rebuilds need no reload; measured faster than an `upstream … resolve` block), `client_max_body_size`, passive health check, POST retry on the next replica (safe thanks to the idempotency key).
- [x] `X-Served-By: <hostname>` response header in the API; the status endpoint returns `judgedBy` (`worker_id`).
- [x] Confirm nothing in the API or worker keeps local state that breaks with replicas, such as in-memory caches or local files outside `JOB_DIR`. Checked: the API keeps only its Postgres pool and Redis connection; the worker writes only `JOB_DIR/job_<submission id>`, unique per submission, so workers sharing the host directory never collide. The reconciler already uses an advisory lock.
- [x] `docker compose up --scale api=3 --scale worker=4` works. Requests split 10/10/10 over 3 APIs; 150 submits judged 38/38/38/36 over 4 workers; killing an API mid-loop gave 150/150 `202`.
- [x] Workers refuse to start beyond one sandbox per physical core (`src/worker/capacity.ts`): physical cores from `/proc/cpuinfo`, workers on the machine from the Docker daemon, ranked by container number so the first ones always fit and only the extra ones refuse (also after a restart). `WORKER_CONCURRENCY` default 10 → 4; `ALLOW_CPU_OVERSUBSCRIPTION=1` for benchmarks. Added after the scaling benchmark showed oversubscription flips verdicts.
- [x] Worker ID gets a random part at start-up (`hostname:pid:random`). Carried over from Phase 2: in a container the pid is always 1 and a restarted container keeps its hostname, so a restarted worker was named like the dead one.

**3.2 Distributed rate limiter** (§3.3)
- [x] `src/api/rateLimit.lua`: token bucket (`HMGET` tokens/timestamp, refill, take, `HSET` + `PEXPIRE`), loaded once with `SCRIPT LOAD` / `EVALSHA` (reload on `NOSCRIPT` after a failover). Uses Redis `TIME`, so API clock skew doesn't matter.
- [x] Express middleware with three layers (`src/api/rateLimit.ts`, on `POST /api/submit` only):
  - per user
  - per IP
  - global backpressure from queue depth (`getWaitingCount()`, cached for 1 s, so you don't run a Redis call per request)
- [x] Fail open for the per-user and per-IP layers, fail closed for the global one. Send `Retry-After` and `X-RateLimit-Remaining` headers. Decided while planning: the global layer keeps the last known depth for 10 s (longer than a Sentinel failover) before failing closed, so short Redis outages keep §4.1's `202`; buckets share the Sentinel Redis (`rl:*`) on a 100 ms-timeout connection (`ARCHITECTURE.md` §3.3, diagram updated).
- [x] Tests against a real Redis (`tests/integration/rateLimit.test.ts`): burst, refill, cap, TTL, 100 concurrent callers over 5 connections taking exactly `capacity` tokens, `NOSCRIPT` reload; middleware: per-user and per-IP `429` with headers, `503` backpressure spending no tokens, fail open on an unreachable Redis, fail closed after the stale window. `tests/unit/rateLimit.test.ts`: depth cache, single-flight, stale window, timeout.

**3.3 Load testing at scale**
- [x] `load_test.py`:
  - `--rate` and `--duration` flags (open model: fixed send schedule), plus `--users`
  - per-replica summary from `X-Served-By` / `judgedBy`
  - status-code breakdown (`202` / `429` / `503`); rejections are counted apart from errors and not polled
  - optionally, a k6 script for constant-arrival-rate tests: **skipped**, `--rate` covers it
- [x] `scripts/rate-limit-burst.sh` (exit check and `DEMO.md` step 7) and `npm run bench:ratelimit` (limiter cost per request).
- [x] Submit-path investigation: `load_test.py` was the bottleneck (one process, pool of 200: 500 at once = 158 req/s); it now caps requests in flight at the pool size (~800 – 880 req/s) and has `--submit-only`. `scripts/bench-submit.sh` + `bench-cleanup.ts` run submit-only benchmarks on a throwaway `bench-*` queue and clean up. Nginx + 3 APIs + the limiter cost ~5 – 10% submit throughput at saturation vs direct to one API (n = 200, 3 runs each; cause not separated). Open: occasional ~1.5 s stalls in bursts of 500 (recorded in `docs/benchmarks.md`; per-hop timing in Phase 5).
- [x] Scaling benchmark: 1 → 2 → 4 workers. Record throughput and p95, and note where the laptop's CPU becomes the limit. 211 → 282 → 291 verdicts/min; the CPU is the limit from 2 workers. At 4 workers, oversubscribed sandboxes flipped 10 near-limit verdicts (recorded in `docs/benchmarks.md`, `ARCHITECTURE.md` §4.7).

### Exit criteria
Met: run at `/finish-phase 3` and again on the final code (`docs/benchmarks.md`, Phase 3 "Final verification").
- Requests are spread over all API replicas, and jobs over all workers (from the load-test summary).
- The 20-requests-from-one-user test accepts exactly the bucket size across 3 replicas.
- When the queue is above the threshold, new submits get `429`/`503` instead of growing the backlog.
- Scaling numbers recorded.

---

## Phase 4 — Event pipeline (Debezium → Kafka → leaderboard)

**Goal:** every result reaches a live, replayable leaderboard without Kafka ever being on the judging path.

### Tasks

**4.1 Kafka + Kafka Connect**
- [x] Compose:
  - `kafka` (KRaft, single broker; `KAFKA_AUTO_CREATE_TOPICS_ENABLE=false`)
  - a topic-init step creating `submission.judged` with e.g. 6 partitions
  - `kafka-connect` using a Debezium Connect image (built: `apache/kafka` + the Debezium Postgres plugin, `infra/kafka-connect/Dockerfile`)
- [x] Migration: `debezium` role with `REPLICATION` and `select` on `event_outbox`.
- [x] `infra/kafka-connect/judge-outbox.json` (§3.8) and `register-connector.sh`, which `PUT`s the config to the Connect REST API. The register step is idempotent, so it's safe to run on every `up`.
- [x] Check the connector config against the docs for the Debezium version you deploy.

**4.2 Leaderboard service** (§3.10)
- [x] `src/leaderboard/consumer.ts`: `kafkajs` consumer group `leaderboard`. For each event:
  - compute `rank_value = round(score × 100) × 10^10 − instructions`
  - `ZADD leaderboard:{problemId} GT rank_value userId`
  - commit offsets **after** the Redis write
- [x] `src/leaderboard/ws.ts`: WebSocket server. Broadcast rank changes, sending a snapshot on connect.
- [x] `src/leaderboard/rebuild.ts`: rebuild the sorted set from the `submissions` table. Used for recovery and by `verify`.
- [x] `web/leaderboard.html`: a minimal live page.
- [x] Unit tests for the rank-value packing (ordering, tie-break, precision limits).

**4.3 Housekeeping**
- [x] Daily outbox cleanup (delete rows older than 7 days), run by the reconciler service on a timer.
- [x] A small analytics consumer in a separate consumer group, for example counting verdicts per problem, to show independent consumers.

### Exit criteria
- Stopping Kafka for 2 minutes: judging continues; the leaderboard catches up afterwards; `verify` passes.
- Killing Kafka Connect mid-run: Debezium resumes; consumers absorb the duplicate events; the leaderboard is correct.
- `rebuild.ts` output matches the live sorted set.
- `verify` v3 includes the leaderboard-vs-database check.

---

## Phase 5 — Observability & demo readiness

**Goal:** the distribution and the recovery are visible on screen and provable by a script. This is `DEMO.md` Part A.

### Tasks

- [x] Carried over from Phase 3: find the ~1.5 s stalls in submit bursts of 500 (`docs/benchmarks.md`, Phase 3 "Burst stalls: open"): per-hop timing (Nginx `$upstream_connect_time`, API request spans) on a stalling run. Use `scripts/bench-submit.sh` (throwaway queue). Closed, not reproduced: per-hop timing built (`TIMING=1`), 0 stalls in 3 × 500, 0 TCP retransmits (`docs/benchmarks.md`).

**5.1 Metrics**
- [x] `src/shared/metrics.ts` (`prom-client`), `/metrics` on every service, labelled by instance. These are the metrics listed in `ARCHITECTURE.md` §3.11 and `DEMO.md` §A.2, including:
  - lease takeovers
  - duplicate commits
  - reconciler re-queues
  - oldest PENDING age
- [x] Debezium lag via Kafka Connect's JMX metrics (JMX exporter), and replication-slot size via `postgres_exporter`.
- [x] `infra/prometheus/`: scrape config (Docker service discovery, so scaled replicas are found automatically) and `alerts.yml`.

**5.2 Dashboards, tracing, logs**
- [x] Grafana provisioned with the "Judge — Distributed Demo" dashboard (`DEMO.md` §A.2 panels).
- [x] OpenTelemetry:
  - API → BullMQ job data (`traceparent`) → worker → `event_outbox` (store `traceparent`; have Debezium's outbox router put it in a Kafka header) → leaderboard consumer
  - Jaeger in compose
- [x] `pino` structured logs with `submissionId`, `workerId`, `attempt` on every line. Replace the `console.log` calls.

**5.3 Demo tooling**
- [x] Demo-mode env file (`.env.demo`) with the short timings from `DEMO.md` §A.3.
- [x] `scripts/chaos/`: one script per `DEMO.md` Part C step, plus `run-all.sh`.
- [x] `scripts/verify.ts` final: all five checks with the pass/fail output from `DEMO.md` Part D; `npm run verify`.
- [x] `scripts/reset.ts`: truncate tables and clear Redis keys between runs.

- [x] Container names in `DEMO.md` (`judge-redis-primary`, `judge-worker-2`) don't match Compose's `judge-<service>-<n>`, and the primary moves after every failover. Use `scripts/chaos/*.sh` (they look the target up) or fix the names. (Noted in Phase 2.) Done: `DEMO.md` now calls the scripts only.

### Exit criteria
- A full `DEMO.md` rehearsal (Parts B–D) runs in ≤ 8 minutes and `verify` passes.
- One submission's trace in Jaeger crosses every service.
- Screenshots and the resume numbers table (`DEMO.md` Part E) filled in.
- `README.md` rewritten: what it is, the architecture diagram, how to run it and the numbers.
- (The screen recording and demo GIF are Phase 7: recorded last, nothing depends on them.)

---

## Phase 6 — Stretch

- **Kubernetes (local k3d):** the **workers only** in a single-node k3d cluster, pointed at the Compose Postgres, Redis and Kafka (the reconciler is a singleton by design, and KEDA needs Prometheus to keep scraping its `queue_jobs`; stateful services on Kubernetes would need operators and prove nothing new). Sandboxes: the k3d nodes get the host's Docker socket, a **local-only** choice (production would need a privileged Docker-in-Docker sidecar, a Job per submission, or another sandbox runtime); the sandbox flags are unchanged.
  - [x] **Rolling worker update under load** (first): `RollingUpdate` replacing one worker at a time, each draining its running jobs on `SIGTERM`. `terminationGracePeriodSeconds` just above the worker's own forced exit (`CONTAINER_TIMEOUT_SECONDS` + 15 s, `src/worker/worker.ts`), so Kubernetes never kills a job the worker would still finish. Measured: deploy a new worker version mid-load, 0 lost submissions, size of the throughput dip, `npm run verify` passes. (Compose could do this with a script; here it's built in and declarative.) **Done:** demoed as a real hotfix (v1 → v2, the version-skew fix: a worker that doesn't know a problem retries instead of committing `RUNTIME_ERROR`), 200/200, 0 lost; 9 comparison runs with Compose `--force-recreate` (no measurable difference at this load: Kubernetes is declarative, not faster). Version label in logs and pods. Pod workers' metrics reach Prometheus through the API server's pod proxy (`k8s/prometheus.yaml`); Grafana has a Kubernetes row (jobs/sec by version, pods vs. KEDA target).
  - [x] **KEDA, surviving worker churn** (second): Prometheus scaler on the reconciler's `queue_jobs` gauge, summing `waiting + prioritized + active + delayed` (active, so it never scales to zero mid-job; delayed, for backoff and lease-wait retries). Reads BullMQ's counts, not its Redis keys, which change between versions. Use `max` if more than one reconciler reports, and set a fallback replica count for when Prometheus is down. Range 0 to the core cap. Presented as surviving workers appearing and disappearing mid-burst, not as saving resources. Measured with a burst test plus `npm run verify`. **Done** (`k8s/keda.yaml`, `scripts/bench-keda.sh`): 0 → 4 workers in 11 s; natural load (burst, 2/s) only removed idle workers, so churn was forced (maximum 4 → 2 → 4 mid-burst): busy pods drained up to ~26 s, 0 lost, 0 retried, `verify` pass. Fallback configured, not tested.
- [x] **Out-of-process measurement:** run contestant code in a child process traced/measured by the driver, so submitted code can't disable the opcode counter or fake output (`ARCHITECTURE.md` §4.7). Needs its own parity check, since opcode counts change. **Done** (`src/worker/driver.py.ts`, §3.6 rule 4): a trusted, non-dumpable parent runs each test in a fresh child; CPU time and limits from the kernel; tests on stdin, only the child's own input; files and IPC wiped between tests; a nonce marks the real result. Time-limit dodging, fake output, reading other tests and caching between tests are closed; the opcode count is harder to forge but not tamper-proof (audit hook; known limit §4.7). 12 adversarial tests. Parity on 751 stored programs: 751/751 same verdict and score (`docs/benchmarks.md`); +33% sandbox time per submission.
- **Public URL: deferred** (decided 2026-12-13). Not needed locally. If revived:
  - Host: Oracle Cloud Always Free Ampere A1 (ARM: check every image for arm64; opcode counts don't change by CPU). If out of capacity: a quieter home region, a smaller shape, a retry script, or pay-as-you-go with a $1 budget alert. Fallback: Tailscale Funnel from the laptop.
  - A `deploy/docker-compose.public.yml` override publishing only Caddy (80/443): Docker's iptables rules bypass `ufw`, so the published Postgres/Redis ports would face the internet.
  - Client-IP fix: Nginx sets `X-Forwarded-For` to `$remote_addr` (`infra/nginx/nginx.conf`), which behind Caddy (or Funnel) is the proxy, so every visitor would share one per-IP bucket. Use Nginx `real_ip` from Caddy and a matching `TRUST_PROXY`; test that two clients get separate buckets.
  - There is no authentication (`user_id` is client-supplied), so lower the public limits and label the page as an open demo, or add a shared demo token.
- **Open (found by the exit-criteria rerun, 2026-12-14):** 2 of 200 submissions were taken over by lease during a rolling update that overlapped a KEDA scale-up (`docs/benchmarks.md`, "Exit criteria, rerun"); 0 lost, but the cause isn't established. A rerun with every pod's log captured did **not** reproduce it (0 taken over); no pod can claim a job before its `SIGTERM` handler exists. Still open.
- [x] **Pod DNS and readiness** (2026-12-14, fixed on `fix-k8s-pod-dns` before Phase 7): on a network with a search domain, each DNS lookup in a pod took 4–12 s, so a new pod needed ~12 s after its capacity check before it could judge, while its readiness probe (the metrics port) already passed. `ndots` doesn't help dotless names; the pods now get the cluster's search domains only (`dnsPolicy: None`), and readiness is `/ready`, 200 only while the worker can take jobs. Start-up 14.8 → 1.9 s; rollout rerun 0 lost, 0 retried (`docs/benchmarks.md`).
- **Second machine: deferred.** Not "one command" with k3d (the cluster lives inside Docker containers): it needs k3s installed directly, networking over Tailscale, and Docker on that machine for the sandbox. The manual Compose route stays in `DEMO.md` Part F.
### Exit criteria
- A rolling worker update mid-load loses 0 submissions and `verify` passes.
- Workers scale on queue depth (from 0, and back) without losing jobs, including when busy workers are removed mid-load; `verify` passes.
- Out-of-process measurement: an adversarial test for each attack, and the parity check over the stored programs gives the same verdict and score.
- Numbers in `docs/benchmarks.md`; `ARCHITECTURE.md` and the diagram match what was built.

---

## Phase 7 — Demo recording

The screen recording and the README GIF. Recorded last, so it shows the finished system; nothing depends on it. Starts from `main` after `v0.6` and the pod DNS and readiness fix.

- [ ] **Record the demo:** a full `npm run demo` (`DEMO.md` Part E: Grafana on one half of the screen, the chaos terminal on the other). Needs the demo timings (`COMPOSE_ENV_FILES=.env,.env.demo`) and 4 Compose workers (`scripts/k8s-up.sh --down` first, or scale the k3d workers to 0: only one set of workers at a time), and creates ~660 submissions.
- [ ] **Cut the GIF:** 60–90 s of Steps 1, 3, 6 and Part D to `docs/img/demo.gif`, and uncomment its line near the top of `README.md`.
- [ ] Optional: a short clip of `DEMO.md` Step 9 (the Kubernetes hotfix rollout, with Grafana's Kubernetes row).

### Exit criteria
- `docs/img/demo.gif` shown in `README.md`; the recorded run's `verify` passes, and its numbers are in `docs/benchmarks.md`.

---

## Cross-cutting checklist (every phase)

- [ ] Tests pass locally (`npm test`) and, once added, in CI (a GitHub Actions workflow running compose + tests).
- [ ] `ARCHITECTURE.md` still matches what was built. Update it in the same PR when the implementation changes a decision.
- [ ] Numbers for this phase recorded in `docs/benchmarks.md`.
- [ ] Phase merged and tagged.
