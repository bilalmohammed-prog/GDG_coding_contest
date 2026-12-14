# Local setup: ports, names, credentials, commands

Everything needed to run the judge stack on this machine by hand. Current as of
Phase 4. Update it when a phase adds services or settings.

## TL;DR

```bash
# This machine runs its own Postgres (5432) and Redis (6379): move the stack's
# host ports out of the way. Needed in EVERY shell that runs `docker compose`.
export POSTGRES_HOST_PORT=5433 REDIS_HOST_PORT=6380

docker compose up -d --build          # build + start everything
docker compose ps -a                  # everything "Up"; migrate + judge-image "Exited (0)"
curl localhost:8080/healthz           # {"ok":true}

npm run test:unit
DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge REDIS_URL=redis://localhost:6380 npm run test:integration

# after a load run: correctness checks (exit 1 on failure); DB statement cost
DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge npm run verify
DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge npm run bench:db

docker compose down                   # stop, keep data
docker compose down -v                # stop AND delete Postgres/Redis data
```

If you forget the `export`, Compose recreates Redis/Postgres on 6379/5432,
fails with `address already in use`, and the API and worker go down with it.
Run the `export` and `docker compose up -d` again.

**Host tests fail with `READONLY You can't write against a read only replica`?** Only
the `redis-primary` container has a host port (6380), and after a failover (the chaos
steps, the demo) it is a replica. Move the primary role back, then restart the workers
(an idle worker can be wedged by the failover until load arrives):

```bash
docker compose exec sentinel-1 redis-cli -p 26379 sentinel get-master-addr-by-name judge-primary
docker compose exec sentinel-1 redis-cli -p 26379 sentinel failover judge-primary   # repeat until it names redis-primary
docker compose restart worker
```

Tip: put the two variables in a `.env` file in the repo root and Compose picks
them up automatically. (A git-ignored `.env` already exists from the old
Supabase setup; add the two lines to it or replace it.)

## Services

Compose project `judge`, network `judge-net`. Container names are `judge-<service>-1`.

| Service | Image | Host port → container port | Role |
|---|---|---|---|
| `postgres` | `postgres:16` | `127.0.0.1:5433` → `5432` (default host port 5432) | Source of truth. `wal_level=logical`, `max_slot_wal_keep_size=2GB` |
| `redis-primary` | `redis:7` | `127.0.0.1:6380` → `6379` (default host port 6379) | BullMQ queue, starts as primary. AOF `everysec`, `noeviction` (`infra/redis/redis.conf`) |
| `redis-replica-1`, `redis-replica-2` | `redis:7` | none | Start as replicas of `redis-primary`; Sentinel promotes one on failover |
| `sentinel-1/2/3` | `redis:7` | none (26379 inside) | Sentinel, master name `judge-primary`, quorum 2, 5 s down-after (`infra/redis/sentinel.conf`) |
| `migrate` | `judge-app` | none | One-shot: applies `migrations/*.sql`, exits 0 |
| `judge-image` | `contest-judge` | none | Build-only: builds the sandbox image, exits 0 |
| `nginx` | `nginx:1.28-alpine` | `0.0.0.0:8080` → `80` | Entry point: round-robin over the `api` replicas (`infra/nginx/nginx.conf`) |
| `api` | `judge-app` | none (3000 inside, reached through `nginx`) | HTTP API; scale with `--scale api=N` |
| `worker` | `judge-app` | none | Judges submissions in Docker sandboxes |
| `reconciler` | `judge-app` | none | Re-queues lost / stuck submissions, gives up at the attempts cap; deletes outbox events older than 7 days (start-up, then daily) |
| `kafka` | `apache/kafka:4.3.2` | `127.0.0.1:9094` → `9094` (HOST listener) | Single KRaft broker, auto topic creation off. Containers use `kafka:9092`. Data in `judge_kafka-data` |
| `kafka-init` | `apache/kafka:4.3.2` | none | One-shot: creates `submission.judged` (6 partitions, LogAppendTime, 7-day retention), exits 0 |
| `kafka-connect` | `judge-kafka-connect` (built from `infra/kafka-connect/Dockerfile`: `apache/kafka:4.3.2` + Debezium 3.7.1 Postgres plugin) | `127.0.0.1:8083` → `8083` | Kafka Connect + Debezium Postgres connector (`judge-outbox`): outbox → `submission.judged` |
| `connect-register` | `curlimages/curl:8.17.0` | none | One-shot: `PUT`s `infra/kafka-connect/judge-outbox.json` (idempotent), exits 0 |
| `leaderboard` | `judge-app` | none (3001 inside, reached through `nginx` at `/leaderboard`) | Kafka consumer (group `leaderboard`) → `leaderboard:{problemId}` sorted sets; live page + WebSocket |
| `analytics` | `judge-app` | none | Kafka consumer (group `analytics`): verdicts per problem, duplicate-event counter |
| `postgres-exporter` | `quay.io/prometheuscommunity/postgres-exporter:v0.18.1` | none (9187 inside) | Postgres metrics for Prometheus, including the Debezium slot's WAL backlog |
| `jaeger` | `jaegertracing/jaeger:2.12.0` | `127.0.0.1:16686` → `16686` (UI); OTLP/HTTP on 4318 inside | Trace collector + UI, in memory (traces are gone after a restart) |
| `grafana` | `grafana/grafana:12.3.0` | `127.0.0.1:3002` → `3000` | "Judge — Distributed Demo" dashboard (home page), provisioned from `infra/grafana/`; anonymous admin, local only |
| `prometheus` | `prom/prometheus:v3.8.0` | `127.0.0.1:9090` → `9090` | Scrapes every container labelled `prometheus.scrape=true` (Docker service discovery, Docker socket read-only); alert rules in `infra/prometheus/alerts.yml` |

Postgres and Redis are bound to `127.0.0.1` only. Nginx on 8080 listens on all interfaces.
Every API response carries `X-Served-By: <container hostname>`.

**Metrics** (Phase 5): every app service serves `GET /metrics` on judge-net only: `api`
on 3000, `leaderboard` on 3001, `worker` / `reconciler` / `analytics` on `METRICS_PORT`
(9100), Kafka Connect's JMX exporter on 9404. Nginx answers 404 for `/metrics`.
Prometheus labels every series with `job` (service) and `replica` (container name).

Startup order: postgres + redis-primary healthy → sentinels healthy, migrate exits 0 →
api, worker, reconciler (the worker also waits for `judge-image`) → nginx once an api is healthy.
Events: kafka healthy → kafka-init exits 0 → leaderboard, analytics, and kafka-connect (also
after migrate) → connect-register once Connect answers. Nothing on the judging path waits for
the event services.

**Event pipeline checks.**

```bash
curl -s localhost:8083/connectors/judge-outbox/status | jq '.connector.state, .tasks[].state'  # RUNNING RUNNING
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
  --topic submission.judged --from-beginning --property print.key=true --max-messages 5
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group leaderboard
docker compose exec postgres psql -U postgres -d judge -c \
  "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)) AS held FROM pg_replication_slots"
open http://localhost:8080/leaderboard                     # live page
```

**Replicas.** `WORKER_CONCURRENCY=2 docker compose up -d --scale api=3 --scale worker=4` (4 workers × 2 sandboxes = this laptop's 8 physical cores; with more, the extra workers refuse to start and log why). Nginx re-resolves
`api` at request time (cached 5 s), so scaling up or down, or rebuilding the api
containers, needs no Nginx restart: new replicas get traffic within ~4 s. A replica killed with
`docker kill` stays down (Docker treats it as a manual stop) until `docker start`.

**Who is primary.** The compose names are only the starting roles. After a failover
(`scripts/chaos/kill-redis-primary.sh`), ask Sentinel:

```bash
docker compose exec sentinel-1 redis-cli -p 26379 sentinel get-master-addr-by-name judge-primary
```

The host port 6380 always goes to the `redis-primary` container, which after a failover
is a read-only replica: host-side tests that write to Redis (the reconciler integration
test) then fail with `READONLY`. Fail back with
`docker compose exec sentinel-1 redis-cli -p 26379 sentinel failover judge-primary`
(repeat until `redis-primary` is chosen), or reset with `docker compose down -v`.
Recreating the stack after a failover starts `redis-primary` as primary again and may drop
queued jobs; Postgres is the source of truth and the reconciler re-queues them.

## Credentials and connection strings

| What | From the host | Inside `judge-net` (containers) |
|---|---|---|
| Postgres | `postgres://postgres:postgres@localhost:5433/judge` | `postgres://postgres:postgres@postgres:5432/judge` |
| Postgres (Debezium) | | user `debezium`, password `debezium` (`DEBEZIUM_DB_PASSWORD`): `REPLICATION` + `SELECT` on `event_outbox` only |
| Kafka | `localhost:9094` | `kafka:9092` |
| Kafka Connect REST | `http://localhost:8083` | `http://kafka-connect:8083` |
| Leaderboard | `http://localhost:8080/leaderboard` (page), `/leaderboard/api/<problemId>` (JSON), `ws://localhost:8080/leaderboard/ws?problem=<id>` | `http://leaderboard:3001` |
| Redis | `redis://localhost:6380` (`redis-primary` only) | via Sentinel: `REDIS_SENTINELS=sentinel-1:26379,sentinel-2:26379,sentinel-3:26379` |
| API | `http://localhost:8080` | `http://api:3000` |

Postgres: user `postgres`, password `postgres`, database `judge`. Local-only, not secrets.

```bash
docker compose exec postgres psql -U postgres -d judge   # psql inside the container (no port needed)
psql postgres://postgres:postgres@localhost:5433/judge   # psql from the host
docker compose exec redis-primary redis-cli              # redis-cli (check it is still primary)
```

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/submit` | Header `Idempotency-Key` (required, ≤128 chars). JSON `{ code, language: "python", problemId, user_id }` → `202 { status: "QUEUED", submissionId }` (a UUID). Same user + key again → the same `submissionId`. `400` bad input, `413` too large, `503` Postgres down |
| `GET` | `/api/submission/:id` | Reads `submission_log`: `{ id, status, verdict, score, instructions, error, attempts }`. `status` is `PENDING`/`RUNNING`/`DONE`/`FAILED`; `verdict` is `SYSTEM_ERROR` when the judge itself failed |
| `GET` | `/healthz` | `{ "ok": true }` |

```bash
curl -s -XPOST localhost:8080/api/submit -H 'content-type: application/json' -H "Idempotency-Key: $(uuidgen)" \
  -d '{"code":"def topKFrequent(nums, k):\n    from collections import Counter\n    return [x for x,_ in Counter(nums).most_common(k)]\n","language":"python","problemId":"top-k-frequent","user_id":1}'
curl -s localhost:8080/api/submission/<submissionId>
```

## Environment variables

Read only through `src/shared/config.ts`. The defaults there are for running on the host.

| Variable | Default | Set in compose to | Meaning |
|---|---|---|---|
| `PORT` | `3000` | `3000` (api) | API listen port inside the container |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/judge` | `…@postgres:5432/judge` | Postgres |
| `DB_POOL_MAX` | `10` | | `pg.Pool` size |
| `REDIS_URL` | `redis://localhost:6379` | | Direct Redis connection, used only when `REDIS_SENTINELS` is empty (host-side dev and tests) |
| `REDIS_SENTINELS` | empty | `sentinel-1:26379,sentinel-2:26379,sentinel-3:26379` | Sentinel mode: ask these for the current primary |
| `REDIS_SENTINEL_NAME` | `judge-primary` | `judge-primary` | Sentinel master name |
| `ENQUEUE_TIMEOUT_MS` | `2000` | | Longest the API waits for an enqueue; after that it answers `202` anyway (the reconciler re-queues) |
| `TRUST_PROXY` | `0` | `1` (api) | Proxy hops Express trusts for the client address (`X-Forwarded-For` from Nginx) |
| `RATE_LIMIT_USER_PER_MIN` / `RATE_LIMIT_USER_BURST` | `5` / `3` | `${…:-5}` / `${…:-3}` (api) | Per-user token bucket on `POST /api/submit` (refill per minute / bucket size). `0` per minute turns it off |
| `RATE_LIMIT_IP_PER_MIN` / `RATE_LIMIT_IP_BURST` | `30` / `30` | `${…:-30}` (api) | Per-IP bucket. **Load tests send everything from one IP: raise both** (e.g. `100000`) |
| `RATE_LIMIT_TIMEOUT_MS` | `100` | | Limiter Redis calls give up after this and fail open |
| `QUEUE_MAX_WAITING` | `1000` | `${QUEUE_MAX_WAITING:-1000}` (api) | Global backpressure: `503` while BullMQ's waiting count is at or above it. `0` turns it off |
| `QUEUE_DEPTH_CACHE_MS` / `QUEUE_DEPTH_STALE_MS` | `1000` / `10000` | | Waiting count read at most once per cache period; trusted for the stale period while Redis is unreachable, then fail closed |
| `BACKPRESSURE_RETRY_AFTER_SECONDS` | `5` | | `Retry-After` on backpressure `503`s |
| `FAULT_SKIP_ENQUEUE` | `0` | `${FAULT_SKIP_ENQUEUE:-0}` (api) | **Dev/test only.** Fraction (0–1) of submits whose enqueue the API skips, to exercise the reconciler |
| `RECONCILER_INTERVAL_SECONDS` | `30` | `${…:-30}` | Time between reconciler passes |
| `RECONCILER_PENDING_AGE_SECONDS` | `120` | `${…:-120}` | A `PENDING` row unchanged this long is checked against BullMQ |
| `RECONCILER_GRACE_SECONDS` | `30` | `${…:-30}` | A `RUNNING` row is checked once its lease expired this long ago |
| `RECONCILER_MAX_ATTEMPTS` | `5` | `${…:-5}` | Claims after which a stale row is marked `FAILED` / `SYSTEM_ERROR` |
| `RECONCILER_BATCH_SIZE` | `500` | | Most stale rows handled per pass |
| `RECONCILER_LOCK_KEY` | `4242001` | | Advisory lock key: one pass at a time across replicas |
| `QUEUE_NAME` | `code-submissions` | | BullMQ queue name |
| `MAX_CODE_LENGTH` | `50000` | | API rejects longer code with `413` |
| `JOB_ATTEMPTS` | `5` | | BullMQ attempts per job (infrastructure errors only; verdicts aren't retried) |
| `JOB_BACKOFF_MS` | `5000` | | First retry delay, doubled each attempt |
| `WORKER_CONCURRENCY` | `4` | `${WORKER_CONCURRENCY:-4}` | Parallel jobs (sandboxes) per worker. All workers' sandboxes on a machine must fit its physical cores, or the extra workers refuse to start: on this laptop (8 cores) 2 × 4 or 4 × 2 |
| `NODE_PHYSICAL_CORES` | `0` (detect) | `${NODE_PHYSICAL_CORES:-0}` | Physical cores for that check; 0 reads `/proc/cpuinfo` |
| `ALLOW_CPU_OVERSUBSCRIPTION` | `0` | `${ALLOW_CPU_OVERSUBSCRIPTION:-0}` | **Benchmarks only.** Start even with more sandboxes than physical cores (warns). Needed to repeat the Phase 0–3 runs at 10 per worker |
| `LEASE_SECONDS` | `90` | | Claim lease. The worker refuses to start unless it exceeds `CONTAINER_TIMEOUT_SECONDS` + 15 |
| `FETCH_STALL_SECONDS` | `30` | | Fetch watchdog: a worker with a free slot that starts no job for this long while jobs wait exits, and Docker restarts it (Redis-failover wedge, `src/worker/fetchWatchdog.ts`). `0` turns it off |
| `TEST_CPU_LIMIT_MS` | `1500` | | Per-test-case CPU time limit. The sandbox's parent measures each test's child process (`RUSAGE_CHILDREN`) and sets its `RLIMIT_CPU` to 1.2× this, rounded up to a second |
| `CONTAINER_TIMEOUT_SECONDS` | `30` | `${CONTAINER_TIMEOUT_SECONDS:-30}` | Whole-sandbox limit (`timeout`) |
| `JOB_DIR` | `/tmp/judge-jobs` | `/tmp/judge-jobs` | Job files; same absolute path on host and worker |
| `JUDGE_IMAGE` | `contest-judge` | | Sandbox image name |
| `TEST_WALL_LIMIT_MS` | `6000` | | Per-test wall-clock backstop for code that sleeps or blocks; keep it ≥ 2 × `TEST_CPU_LIMIT_MS` ÷ 0.5 |
| `SANDBOX_CPUSET` | empty | | **Local benchmarks only.** Pins sandboxes to these CPUs (`--cpuset-cpus`), e.g. one per physical performance core, for reproducible verdicts near the limit |
| `JUDGE_IMAGE_ID` | empty | | Expected image ID (`sha256:…`); if set, the worker refuses to start with a different image |
| `MIGRATIONS_DIR` | `migrations` | | Where `migrate` finds SQL files |
| `OUTBOX_RETENTION_DAYS` | `7` | `${OUTBOX_RETENTION_DAYS:-7}` (reconciler) | Outbox events older than this are deleted; `verify` checks events only inside this window |
| `OUTBOX_CLEANUP_INTERVAL_SECONDS` / `OUTBOX_CLEANUP_BATCH_SIZE` | `86400` / `5000` | | Cleanup period (first run at start-up) and rows per `DELETE` |
| `KAFKA_BROKERS` | `localhost:9094` | `kafka:9092` (leaderboard, analytics) | Brokers, `host:port,…` |
| `KAFKA_TOPIC` | `submission.judged` | | Event topic |
| `LEADERBOARD_GROUP` / `ANALYTICS_GROUP` | `leaderboard` / `analytics` | | Consumer groups |
| `LEADERBOARD_PORT` | `3001` | `3001` | Leaderboard HTTP + WebSocket port |
| `LEADERBOARD_TOP_N` | `50` | | Entries per problem sent to browsers |
| `LEADERBOARD_CHANNEL` | `leaderboard-updates` | | Redis pub/sub channel: consumers announce changed problems to every WebSocket server |
| `LEADERBOARD_PUSH_INTERVAL_MS` | `250` | | At most one snapshot per problem per interval |
| `WEB_DIR` | `web` | | Static pages (`leaderboard.html`) |
| `METRICS_PORT` | `9100` | | `/metrics` port of the worker, reconciler and analytics consumer |
| `OTEL_SERVICE_NAME` | `judge` | one per service (`api`, `worker`, …) | Service name on logs and traces |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | empty (tracing off) | `http://jaeger:4318` | Trace collector. Services load `dist/src/shared/otel.js` with `node --import`; empty turns tracing off |
| `LOG_LEVEL` | `info` (`warn` under vitest and the chaos scripts) | `${SERVICE_LOG_LEVEL:-info}` | pino level. Compose reads `SERVICE_LOG_LEVEL`, so a host tool's `LOG_LEVEL` never leaks into recreated containers |

Compose-only (picks the host ports):

| Variable | Default | Use on this machine |
|---|---|---|
| `POSTGRES_HOST_PORT` | `5432` | `5433` |
| `REDIS_HOST_PORT` | `6379` | `6380` |
| `API_HOST_PORT` | `8080` | `8080` (Nginx) |
| `KAFKA_HOST_PORT` | `9094` | `9094` (host listener, also advertised to host clients) |
| `CONNECT_HOST_PORT` | `8083` | `8083` (Kafka Connect REST) |
| `PROMETHEUS_HOST_PORT` | `9090` | `9090` (Prometheus UI and API) |
| `GRAFANA_HOST_PORT` | `3002` | `3002` (3000 is taken on this machine) |
| `JAEGER_UI_HOST_PORT` | `16686` | `16686` |
| `DEBEZIUM_DB_PASSWORD` | `debezium` | must match the role's password in `migrations/0006_debezium.sql` |
| `SCHEDULED_REBALANCE_MAX_DELAY_MS` | `0` in compose (Connect's own default 300000) | keep `0` with one Connect worker: otherwise the connector stays unassigned for 5 min after Kafka or Connect restarts |

Host-side tools:

| Variable | Default | Used by |
|---|---|---|
| `JUDGE_URL` | `http://localhost:8080` | integration test, `load_test.py` (or `--url`) |
| `DATABASE_URL` | see above, **set to `…@localhost:5433/judge`** | integration test, `npm run migrate`, `verify`, chaos scripts use `docker compose exec` instead |
| `REDIS_URL` | `redis://localhost:6379`, **set to `redis://localhost:6380`** | integration tests (throwaway queue / per-run keys), `verify` (leaderboard check), `leaderboard:rebuild` |
| `TEST_DATABASE_URL` | `DATABASE_URL` with `_test` appended to the database name (`judge_test`) | integration tests that commit results directly (`db.test.ts`, `leaderboard.test.ts`). Created and migrated by `tests/setup/global.ts`. Debezium doesn't capture it, so test commits never reach the live leaderboard |
| `KAFKA_BROKERS` | `localhost:9094` | `scripts/bench-events.ts` |
| `CHAOS_TIMEOUT_SECONDS` | 600 / 60 | chaos scripts: how long to wait for recovery / failover |

Note: without `DATABASE_URL`, the integration test connects to port 5432, which is
this machine's native Postgres, not the stack's.

## Volumes, mounts, images

- Named volumes: `judge_pgdata` (Postgres data, including the Debezium replication slot), `judge_redis-primary-data`, `judge_redis-replica-1-data`, `judge_redis-replica-2-data` (Redis AOF), `judge_kafka-data` (Kafka log, including Connect's offsets/config topics), `judge_prometheus-data` (7 days of metrics). Sentinels keep their rewritten config in an anonymous `/data` volume. `docker compose down -v` deletes all of them.
- Worker mounts:
  - `/var/run/docker.sock`: starts sandbox containers on the host's Docker daemon. The worker runs as `root` to use it.
  - `/tmp/judge-jobs:/tmp/judge-jobs`: same path on both sides, because the host daemon resolves the sandbox's `-v` paths on the host. Created as root on first start. Each job's folder is deleted afterwards.
- Nginx mounts `infra/nginx/nginx.conf` as a single file. Most editors save by replacing the file, and the running container keeps the old one, so `nginx -s reload` changes nothing. After editing it, run `docker compose up -d --no-deps --force-recreate nginx`.
- Images: `judge-app` (`Dockerfile.app`: node:22-bookworm-slim pinned by digest, plus the Docker CLI), `contest-judge` (`Dockerfile.judge`: python:3.10-slim pinned by digest), `judge-kafka-connect` (`infra/kafka-connect/Dockerfile`: `apache/kafka:4.3.2` + the Debezium Postgres plugin, pinned by SHA-256).

## Running outside Docker (dev)

The stack's Postgres and Redis must be up (`docker compose up -d postgres redis-primary`), then:

```bash
export DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge REDIS_URL=redis://localhost:6380
npm run migrate
npm run dev:api        # :3000
npm run dev:worker     # needs the contest-judge image and Docker access on the host
```

The compose worker creates `/tmp/judge-jobs` as root, so a host worker run as your
user can't write there. Give it its own folder: `JOB_DIR=/tmp/judge-jobs-dev npm run dev:worker`.

## Other commands

```bash
docker compose logs -f worker                  # follow worker logs
docker compose logs -f --no-log-prefix worker | npx pino-pretty   # the same JSON lines, readable
docker compose up -d --build worker api        # rebuild after code changes (keep the export!)
python load_test.py --url http://localhost:8080

# Load tests send everything from one IP: raise the per-IP limit first (Phase 3)
export RATE_LIMIT_IP_PER_MIN=100000 RATE_LIMIT_IP_BURST=100000
export WORKER_CONCURRENCY=2                                  # 4 workers x 2 = 8 physical cores
docker compose up -d --scale api=3 --scale worker=4          # keep the scale on every `up`
python load_test.py --quiet -n 500                           # burst; per-replica spread at the end
python load_test.py --quiet --rate 20 --duration 60          # constant arrival rate
QUEUE_MAX_WAITING=100 docker compose up -d --scale api=3 --scale worker=1   # see backpressure 503s
scripts/rate-limit-burst.sh 20                               # 1 user: expect 3 x 202, 17 x 429
npm run bench:ratelimit                                      # limiter cost per request (REDIS_URL)
# Submit path only, no judging: throwaway bench-* queue, workers + reconciler stopped,
# cleans up and restores the stack on exit. Prints the submission count first.
scripts/bench-submit.sh S5 nginx 3 on 200 3                  # label, direct|nginx, APIs, limiter on|off, n, runs
docker compose logs -f reconciler sentinel-1     # recovery and failover events

# Kubernetes (Phase 6): workers on a local k3d cluster (needs k3d + kubectl), the rest in Compose
docker compose build worker && scripts/k8s-up.sh v1   # create cluster, stop Compose workers, deploy v1
scripts/k8s-up.sh v2                                   # rolling update to v2 (build first)
kubectl get pods -L version -w                         # watch it
kubectl logs -l app=judge-worker -f --prefix           # worker logs ("version" on every line)
SQUEEZE_AT=30 scripts/bench-keda.sh 200                # KEDA: burst from 0 workers, max 4 -> 2 -> 4 mid-load
# Prometheus scrapes the pods through the API server; k8s-up.sh writes infra/prometheus/k8s/
# (git-ignored: scrape config, token, CA) and reloads Prometheus. Grafana: Kubernetes row.
scripts/bench-rollout.sh none|k8s|compose              # 200 judged, deploy at +30 s (docs/benchmarks.md)
scripts/k8s-up.sh --down && docker compose up -d worker   # back to Compose workers

# Chaos (Phase 2), each while a load test runs; then `npm run verify`
scripts/chaos/kill-worker.sh [replica=1] [restart_after=5]   # prints recovery time
scripts/chaos/kill-redis-primary.sh [restart_after=15]       # prints failover time
FAULT_SKIP_ENQUEUE=0.1 docker compose up -d api              # 10% lost enqueues (set back to 0 after!)

# Demo (Phase 5): short timings from .env.demo, every chaos step, then verify (~7 min,
# ~660 judged submissions). Use the same exports in this shell for the whole demo:
# Step 2 runs `docker compose up --scale` from it.
export COMPOSE_ENV_FILES=.env,.env.demo                      # .env.demo alone if you have no .env
docker compose up -d --scale api=3 --scale worker=4          # .env.demo sets WORKER_CONCURRENCY=2
npm run demo                                                 # scripts/chaos/run-all.sh; log in tmp/
npm run reset -- --yes                                       # wipe submissions, queue, leaderboard
unset COMPOSE_ENV_FILES; docker compose up -d --scale api=3 --scale worker=2   # back to production timings
# Grafana http://localhost:3002, Jaeger http://localhost:16686, Prometheus http://localhost:9090

# Event pipeline (Phase 4). Host-side tools need the stack's Postgres/Redis/Kafka:
export DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge REDIS_URL=redis://localhost:6380
npm run verify                                     # v3: + leaderboard vs submissions (waits up to 30 s)
npm run leaderboard:rebuild -- --check             # diff the live board against submissions
npm run leaderboard:rebuild                        # rebuild it (safe while the consumer runs)
npx tsx scripts/bench-events.ts --duration 120     # commit->Kafka, commit->leaderboard p50/p95
scripts/chaos/stop-kafka.sh [down_seconds=120]     # during a load test: catch-up time, events lost
scripts/chaos/kill-kafka-connect.sh [restart_after=15]  # duplicates absorbed, events lost
npm run typecheck
```
