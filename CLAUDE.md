# GDG Contest Judge — distributed rewrite

A code-judging backend (contestants submit Python; it runs in Docker sandboxes and is
scored by opcode count) being rebuilt as a **distributed system**. It's a resume project:
every component has to be justified by a real problem, and every claim backed by a test or
a measured number.

## Read these first

| File | What it is |
|---|---|
| `ARCHITECTURE.md` | Target design: **source of truth for decisions**. §4 lists every failure case and how it's handled. |
| `IMPLEMENTATION_PLAN.md` | Phases 0–6, tasks as checkboxes, exit criteria per phase. **Shows where the work currently is.** |
| `DEMO.md` | The live demo the system must support at the end (Phase 5). |
| `docs/benchmarks.md` | Measured numbers per phase. |
| `docs/architecture.mmd` / `.png` | Diagram source and render. |

`README.md` is the project overview (demo numbers, how to run it); the original hosted system is in `docs/history.md`.

## How to work on a phase

- Use `/start-phase <N> [task]` to begin or resume a phase, and `/finish-phase <N>` to check its exit criteria.
- **One phase per branch:** `phase-<N>-<name>` (e.g. `phase-0-foundations`). Never commit phase work directly to `main`.
- **Keep the system runnable** at the end of every phase. Commit at natural checkpoints within a phase.
- **Tick the checkboxes** in `IMPLEMENTATION_PLAN.md` as tasks are completed, in the same commit as the work.
- **A phase is done only when its exit criteria pass.** Record its numbers in `docs/benchmarks.md`.
- **If the implementation shows a design decision is wrong,** stop and explain it before changing course. When it's agreed, update `ARCHITECTURE.md` (and the diagram, if affected) in the same change.
- **Stay in scope.** Don't build later-phase features early; note them in the plan instead.

## Invariants: don't break these

1. **Postgres is the source of truth.** Redis, Kafka and the leaderboard are derived and can be rebuilt from it.
2. **Save before enqueue.** The API writes `submission_log` before adding the BullMQ job (`jobId = submission id`).
3. **Results only through `commit_result`.** It marks the row `DONE` conditionally (`status <> 'DONE'`), max-merges the best score, and inserts the outbox event, all in one transaction. Never write `submissions` or `event_outbox` any other way.
4. **Events only through the outbox.** Workers never publish to Kafka. Kafka and Debezium are never on the judging path.
5. **Lease > max judge time.** `LEASE_SECONDS` must exceed the container timeout plus start-up, or slow jobs get re-queued.
6. **Verdicts vs. infrastructure errors.** The contestant's code failing is a verdict (commit it). Docker, DB or disk failing is an `InfraError` (release the lease, rethrow, BullMQ retries).
7. **The sandbox flags stay** (`--network=none`, `--read-only`, `--memory`, `--pids-limit`, `--cpus`, tmpfs `noexec`). Never weaken them, and never run contestant code outside the sandbox.
8. **Everything runs locally** with Docker Compose. No Supabase, Upstash or Vercel; Postgres access uses the `pg` driver.

## Code conventions

- TypeScript, ESM, `"module": "nodenext"`: relative imports need the **`.js` extension** (`import { db } from './shared/db.js'`).
- `verbatimModuleSyntax`: use `import type` for type-only imports.
- `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are on. Handle `undefined` from index access, and don't assign `undefined` to optional properties.
- Configuration comes from env vars through `src/shared/config.ts` (from Phase 0). No hard-coded hosts, ports or timings.
- SQL schema changes go in numbered files in `migrations/`. Never edit a migration that has already been applied; add a new one.
- Follow the target repo layout in `IMPLEMENTATION_PLAN.md`.

## Commands

Ports, container names, credentials and every env var: `LOCAL_SETUP.md`.

```bash
docker compose up -d --build                         # whole stack
WORKER_CONCURRENCY=2 docker compose up -d --scale api=3 --scale worker=4  # replicas (Phase 3+; 4 x 2 sandboxes = 8 physical cores, extra workers refuse to start)
docker compose logs -f worker
scripts/k8s-up.sh v<N>                               # Phase 6+: workers on local k3d (builds, then rolls out); --down to remove
docker compose exec postgres psql -U postgres        # inspect the DB
npm test                                             # unit + integration tests
npm run verify                                       # correctness checks after a load run (Phase 1+)
python load_test.py                                  # load test
```

## Gotchas

- **Host ports 5432/6379 may be taken** (they are on the main dev machine: native Postgres and Redis). Then `export POSTGRES_HOST_PORT=5433 REDIS_HOST_PORT=6380` in every shell before any `docker compose up` (forgetting it breaks the running stack), and run host-side tests with `DATABASE_URL=postgres://postgres:postgres@localhost:5433/judge` (without it they silently hit the native Postgres). Details in `LOCAL_SETUP.md`.

- **Docker socket paths.** Workers start sandboxes through the host's Docker socket, so `-v` paths are resolved on the **host**. The job directory must be mounted at the same absolute path on host and container (`JOB_DIR`, e.g. `/tmp/judge-jobs`).
- **Advisory locks need a dedicated connection.** The reconciler holds its lock on its own `pg.Client`, not a pooled connection.
- **BullMQ `jobId` dedup.** Re-adding a job whose id still exists (even `completed`/`failed`) is silently ignored. Remove the old job first.
- **After a Redis failover, host port 6380 may be a replica** (only `redis-primary` is published): host tests fail with `READONLY`. Fail back with `sentinel failover judge-primary` (see `LOCAL_SETUP.md`), then restart the workers.
- **Stale config mounts.** Prometheus and Grafana bind-mount `infra/prometheus` and `infra/grafana`. If such a directory is recreated while they run (a branch switch or checkout can do it), the container keeps the old, deleted one: config reloads fail with "no such file" and new dashboards don't appear. Fix: `docker compose up -d --no-deps --force-recreate prometheus grafana`.
- **Demo timings** live in `.env.demo` (short lease and timeouts). Never use them as production defaults.
