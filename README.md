# Distributed Code Judge

A code-judging backend for a speed-coding contest. Contestants submit Python over HTTP;
each submission runs in a locked-down, single-use Docker sandbox, is scored by **opcode
count** (faster code scores higher, independent of machine load), and the best score per
contestant goes onto a live leaderboard.

It started as a single hosted app (Supabase, Upstash, Vercel; see
[`docs/history.md`](docs/history.md)) and was rebuilt, in measured phases, as a
**distributed system that runs locally with Docker Compose**: several API replicas behind
Nginx, a Redis queue with Sentinel failover, N workers, a Postgres source of truth with a
transactional outbox, Debezium → Kafka → consumers for the leaderboard, and Prometheus,
Grafana and Jaeger to watch it. Optionally the workers run on a local Kubernetes (k3d)
cluster instead, with rolling updates and KEDA scaling them on queue depth. Every component is there because a failure case needed
it (`ARCHITECTURE.md` §4), and every claim below is a test or a measured number
([`docs/benchmarks.md`](docs/benchmarks.md)).

**Stack:** TypeScript (Node 22, ESM) · Express · BullMQ · Redis + Sentinel · PostgreSQL ·
Debezium · Kafka (KRaft) · Docker · Nginx · Kubernetes (k3d) + KEDA · Prometheus · Grafana ·
OpenTelemetry/Jaeger · pino

<!-- Demo GIF (IMPLEMENTATION_PLAN.md, Phase 7): record with DEMO.md Part E, save as docs/img/demo.gif, then uncomment.
![The demo: chaos steps on the left, Grafana on the right](docs/img/demo.gif)
-->

## The demo, in numbers

One command, `npm run demo`, runs every chaos step of [`DEMO.md`](DEMO.md) while a load
test submits 2 programs a second, then verifies the results against Postgres. Final run
of 2026-12-13 (3 APIs, 4 workers × 2 sandboxes, demo timings from `.env.demo`):

| What happened | Measured |
|---|---|
| Whole run: 7 chaos steps + verification | **6.4 min**, 661 submissions |
| Submissions lost / best scores wrong / duplicate results | **0 / 0 / 0** (`verify` PASS) |
| Same verdict and score for the same program across four chaos runs | **655 / 656** (one program sits right at the CPU limit) |
| Time to verdict through all of it (submit → `DONE`) | p50 **4.2 s**, p95 **47.4 s** |
| A worker SIGKILLed mid-judge | its submission done **48 s** later (30 s lease; 38–52 s over four runs) |
| A worker frozen past its lease, then woken up | taken over by another worker; the zombie's late commit **refused** |
| Redis primary SIGKILLed | Sentinel promotes a replica in **6.7 s**; a worker wedged by it restarts itself, all judging again at 48 s |
| Kafka stopped for 60 s | judging carried on (82 verdicts); consumers **caught up 16 s** after restart |
| 20 submits from one user, spread over 3 API replicas | 3 accepted, 17 rejected: the limit holds across replicas |
| Throughput, 1 → 4 workers (500-submission bursts) | 211 → 291–300 verdicts/min, bounded by the laptop's 8 cores |

The rehearsals before it found two real bugs, both in how Redis clients survive a
Sentinel failover. Workers idle at the moment of the failover never fetched again
(BullMQ's blocking connection stays `reconnecting`), and once the leaderboard's client
ended for good while its healthcheck stayed green; `verify` passed anyway, because the
events it missed beat nobody's best. Each was reproduced, then handled by restarting the
affected process (a per-worker fetch watchdog; services exit when a Redis client dies),
and `verify` gained a consumer-lag check so a dead consumer can't pass again. The story,
with the numbers, is in `docs/benchmarks.md`, Phase 5.

```
verify (submissions since 2026-12-13T12:29:49.909Z)
✔ 661/661 submissions reached DONE or FAILED                   (0 lost or stuck; DONE 661)
✔ best scores match the recomputed maximum                     (0 mismatches)
✔ every DONE submission has exactly 1 event, every other none  (0 wrong; judged in the last 7 days)
✔ Redis leaderboard matches the submissions table              (0 differences in 665 entries; waited 0.0 s)
✔ Kafka consumers have applied every event                     (lag leaderboard=0 analytics=0; waited 0.0 s)
ℹ 2 submissions were retried or taken over (max 2 claims) — 0 duplicate results
PASS: all checks hold
```

![Grafana during the demo run: jobs per worker, queue depth, time to verdict, recoveries](docs/img/grafana-demo-run.png)

## Architecture

![Architecture](docs/architecture.png)

A submission's path (source of truth for every decision: [`ARCHITECTURE.md`](ARCHITECTURE.md)):

1. **Enter.** Nginx round-robins over the API replicas. A Redis Lua token bucket limits
   per IP and per user across all replicas; past `QUEUE_MAX_WAITING` jobs, submits get
   `503` (backpressure) instead of growing the backlog.
2. **Save, then enqueue.** The API writes the submission to Postgres (`submission_log`,
   `PENDING`) *before* adding a BullMQ job that carries only its id (`jobId` = id). If
   Redis is down the row is already safe; the reconciler enqueues it later. Retries with
   the same `Idempotency-Key` return the same submission.
3. **Claim with a lease.** A worker calls `claim_submission`: `RUNNING` with a lease in
   Postgres. A crashed or frozen worker's lease expires and another worker takes over
   (`TAKEN_OVER`).
4. **Judge.** The contestant's function runs in a single-use container (no network,
   read-only, memory/PID/CPU limits, non-root) under a driver that counts opcodes and
   enforces CPU-time limits. The contestant's failures are verdicts; Docker or database
   failures are infrastructure errors that release the lease and retry.
5. **Commit once.** `commit_result` marks the row `DONE` only if it isn't already,
   max-merges the best score, and inserts an outbox event, in one transaction. A
   duplicate run changes nothing.
6. **Recover.** The reconciler (one instance at a time, by Postgres advisory lock)
   re-queues rows whose job was lost or whose lease expired, and fails a submission after
   5 claims so a poison submission can't loop.
7. **Publish.** Debezium reads the outbox from Postgres's WAL and publishes to Kafka;
   the leaderboard applies events with `ZADD GT` (duplicates and reordering are harmless)
   and pushes to browsers over WebSocket. Kafka is never on the judging path, and the
   leaderboard can be rebuilt from Postgres.

**Observability.** Every service exposes Prometheus metrics (found by Docker service
discovery, so scaled replicas appear on their own), logs JSON through pino with
`submissionId`/`workerId`/`traceId` on every line, and traces through OpenTelemetry. The
W3C trace context rides along the job, the database row, the outbox and the Kafka header,
so one submission is one trace across the API, worker and consumers:

![One submission's trace in Jaeger, across api, worker, leaderboard and analytics](docs/img/jaeger-trace.png)

In [this trace](docs/img/jaeger-trace-worker-crash.png) the first worker was SIGKILLed
right after claiming the job (its spans end with a missing parent); 36.5 s later, after
its lease expired, another worker took the job over.

## Run it

Needs Docker with Compose v2, Node 22 and Python 3 with `httpx`. No cloud accounts.

```bash
npm install
docker compose up -d --build                 # build, migrate, start everything
WORKER_CONCURRENCY=2 docker compose up -d --scale api=3 --scale worker=4   # 4 workers x 2 sandboxes <= 8 physical cores (more workers refuse to start)

curl localhost:8080/healthz                  # through Nginx
open http://localhost:8080/leaderboard       # live leaderboard
open http://localhost:3002                   # Grafana dashboard "Judge — Distributed Demo"
open http://localhost:16686                  # Jaeger traces
npm test                                     # unit + integration (integration needs the stack)

# optional: the workers on a local Kubernetes cluster (needs k3d + kubectl), KEDA scaling them
scripts/k8s-up.sh v1                         # create the cluster, deploy workers as v1
scripts/k8s-up.sh v2                         # rolling update to v2
scripts/k8s-up.sh --down                     # back to Compose: docker compose up -d worker

# the demo: short timings, then every chaos step + verification
export COMPOSE_ENV_FILES=.env,.env.demo     # .env.demo alone if you have no .env
docker compose up -d --scale api=3 --scale worker=4
npm run demo                                 # ~7 min; or run scripts/chaos/<step>.sh one by one
npm run reset -- --yes                       # wipe submissions, queue and leaderboard between runs
```

Ports, container names, credentials and every env var: [`LOCAL_SETUP.md`](LOCAL_SETUP.md).
If ports 5432/6379 are taken locally, set `POSTGRES_HOST_PORT`/`REDIS_HOST_PORT` (see there).

## Judging and scoring

### Sandbox (one container per submission)

| Constraint | Value | Purpose |
|---|---|---|
| `--memory` | `128m` | caps memory blowups |
| `--cpus` | `0.5` | throttles CPU-bound abuse |
| `--pids-limit` | `20` | stops fork-bombs |
| `--network=none` | — | no outbound network from contestant code |
| `--user=65534:65534` | non-root | lets the driver block `fork` with `RLIMIT_NPROC` (root ignores it) |
| parent + child per test | — | a trusted parent runs each test in a fresh child Python and measures it from outside: contestant code can't fake its time, its output or see other tests (`ARCHITECTURE.md` §3.6 rule 4) |
| `--read-only` + `--tmpfs /tmp` | `noexec,nosuid,16m` | contestant code can't write to or execute from disk |
| per-test CPU limit | 1.5s CPU | a test is TLE if the child's CPU time, from the kernel (`RUSAGE_CHILDREN`), is over the limit |
| per-test wall limit | 6s | the parent kills a child that sleeps or blocks (uses no CPU time) |
| `RLIMIT_CPU` | per test, 2s | set on the child before its code runs: the kernel stops it at 1.2× the limit (rounded up), whatever the code does |
| outer `timeout` | 30s | whole-run wall-clock backstop |
| `PYTHONHASHSEED=0` | fixed | deterministic hashing → deterministic dict/set iteration order across runs |

### Scoring model

- Problem: **Top-K Frequent Elements** (LeetCode 347 equivalent), registered under
  `problemId: "top-k-frequent"` in `src/problems/`. New problems plug in by
  implementing the `ProblemModule` interface (`entryFunctionName`, `testCases`,
  `validateOutput`, `answersMatch`) — the worker and driver-script generator are
  problem-agnostic.
- **Partial credit, not all-or-nothing.** Every test case is evaluated (no early
  break), so a submission that passes 5/7 tests still banks points for those 5.
- Each passing test contributes `min(1, scoringReferenceInstructions / instructionsUsed)`
  points — faster (fewer-instruction) solutions score closer to `1.0` per test; slow
  but correct solutions score less, but never zero.
- Passing *all* tests adds a `+10` bonus and sets status `ACCEPTED`. Partial passes are
  `WRONG_ANSWER` with the accumulated partial score. Zero passes fall back to the first
  failure's status (`RUNTIME_ERROR` / `TIME_LIMIT_EXCEEDED` / `WRONG_ANSWER`) with score `0`.
- **Tie-aware correctness check**: Top-K-Frequent can have multiple valid outputs when
  the k-th and (k+1)-th most frequent elements are tied. `answersMatch` doesn't compare
  against one fixed expected array — it recomputes the full frequency map and accepts
  any output that (a) has exactly `k` elements, (b) contains only elements that actually
  appear in `nums`, and (c) includes every element with frequency strictly greater than
  the k-th frequency. This avoids unfairly failing correct-but-differently-ordered
  answers.

## Repository layout

```
src/
  shared/      config.ts (every env setting), db.ts, redis.ts (Sentinel-aware), queue.ts,
               kafka.ts, metrics.ts (Prometheus), logger.ts (pino), tracing.ts + otel.ts
  api/         server.ts (submit, status, health, metrics), rateLimit.ts (+ Lua bucket)
  worker/      worker.ts (claim -> judge -> commit), judge.ts (docker run + scoring),
               driver.py.ts, capacity.ts (cores guard), fetchWatchdog.ts, errors.ts
  reconciler/  reconciler.ts (re-queues lost / stuck work, outbox cleanup, state gauges)
  leaderboard/ consumer.ts (Kafka -> ZADD GT), ws.ts (page + WebSocket), rebuild.ts
  analytics/   consumer.ts (verdict counts, duplicates counted once)
  problems/    the ProblemModule contract and the registered problems
migrations/    numbered SQL files (claim_submission, commit_result, ...)
infra/         nginx, redis + sentinel, kafka-connect (Debezium, JMX exporter),
               prometheus (scrape config, alerts), grafana (provisioned dashboard)
scripts/       verify.ts, reset.ts, migrate.ts, benchmarks, chaos/ (one script per demo step + run-all.sh)
k8s/          k3d workers: worker.yaml (Deployment, RBAC), keda.yaml, Prometheus pod scraping
tests/         unit/ and integration/ (vitest)
docs/          benchmarks.md (every measured number), architecture diagram, history.md
```

| Document | What it is |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | The design and why; §4 lists every failure case and how it's handled |
| [`docs/benchmarks.md`](docs/benchmarks.md) | Measured numbers per phase, including what didn't work |
| [`DEMO.md`](DEMO.md) | The live demo script, step by step |
| [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) | The phases and their exit criteria |
| [`LOCAL_SETUP.md`](LOCAL_SETUP.md) | Ports, env vars, troubleshooting |
| [`docs/history.md`](docs/history.md) | The original hosted deployment and what was learned from it |

## API reference

**`POST /api/submit`**, with header `Idempotency-Key: <uuid>` (required; retrying with
the same key returns the same submission)
```json
{
  "code": "def topKFrequent(nums, k):\n    ...",
  "language": "python",
  "problemId": "top-k-frequent",
  "user_id": 1
}
```
→ `202 { "status": "QUEUED", "submissionId": "6f1c…" }`, with `X-RateLimit-Remaining`.
Rejections: `429` (per-user or per-IP limit) or `503` (queue backlog full), both with
`Retry-After`; retry with the same `Idempotency-Key`. `400`/`413` for invalid payloads.

**`GET /api/submission/:id`**
→
```json
{
  "id": "6f1c…",
  "status": "DONE",
  "verdict": "ACCEPTED",
  "score": 16.25,
  "instructions": 48213,
  "error": null,
  "attempts": 1,
  "judgedBy": "c0c4ea89581f:1:d75bf9cd"
}
```
`judgedBy` is the worker that last claimed it (`hostname:pid:random`).
`status` is `PENDING`, `RUNNING`, `DONE` or `FAILED`. A `FAILED` submission has verdict
`SYSTEM_ERROR`: the judge failed, not the contestant's code.

## Load testing

Sends up to 1000 submissions (a mix of correct, inefficient, wrong, crashing and
deliberately slow/hanging solutions) concurrently, polls each to a verdict, and prints
throughput, the verdict breakdown and p50/p95 time to verdict.

```bash
pip install httpx                # or use a virtualenv
# every request comes from one IP: raise the per-IP limit on the stack first
RATE_LIMIT_IP_PER_MIN=100000 RATE_LIMIT_IP_BURST=100000 WORKER_CONCURRENCY=2 docker compose up -d --scale api=3 --scale worker=4
python load_test.py -n 500 --quiet            # burst, against http://localhost:8080
python load_test.py --rate 20 --duration 60   # constant arrival rate
python load_test.py --url http://host:8080    # or JUDGE_URL=...
```

The summary also shows the `202`/`429`/`503` breakdown and how submits spread over the
API replicas (`X-Served-By`) and jobs over the workers (`judgedBy`).

Measured numbers for each phase are in `docs/benchmarks.md`.
