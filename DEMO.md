# Distributed Demo — Execution Plan & Runbook

How to show, on a single laptop, that the judge is **actually distributed**: work is shared
across independent replicas, failures of individual components don't lose or corrupt
anything, and the final results are provably correct.

This plan assumes the architecture in [`ARCHITECTURE.md`](ARCHITECTURE.md). Part A lists
what has to exist before the demo can run; Parts B–E are the demo itself.

> **What the audience should leave with:** "Requests were spread over 3 API servers and
> 4 workers. The presenter killed workers, failed over Redis, took Kafka down and froze a
> worker mid-job. Afterwards a script proved 0 submissions were lost and every score was
> correct."

---

## Part A — Build checklist (before the first rehearsal)

### A.1 Features the demo depends on

| Needed for | Item | Roadmap phase |
|---|---|---|
| Correct results under duplicates | `claim_submission`, `commit_result`, reconciler | 1–2 |
| Replicas | Docker Compose with `api`, `worker`, Nginx | 3 |
| Rate-limit demo | Redis Lua token bucket | 3 |
| Kafka outage demo | `event_outbox`, Debezium connector, leaderboard service | 4 |
| Dashboards and traces | Prometheus metrics, Grafana dashboard, OTel → Jaeger | 5 |

### A.2 Instrumentation to add (small, but it's what makes distribution *visible*)

- [x] **API:** add a response header `X-Served-By: <hostname>` to every response.
- [x] **Worker:** store `worker_id` (container hostname) on the row when claiming, and return `judgedBy` from `GET /api/submission/:id`.
- [x] **Load test:** print a per-replica summary at the end (`api-1: 412, api-2: 398, …` and `worker-1: 260, …`).
- [x] **Metrics with a per-replica label** (`replica`, the container name, added by Prometheus): `judge_jobs_completed_total`, `api_requests_total`, `queue_jobs{state="waiting"}`, `judge_duration_seconds`, `time_to_verdict_seconds`, `commit_duplicates_total`, `lease_takeovers_total`, `reconciler_requeues_total`.
- [x] **Grafana dashboard** "Judge — Distributed Demo" (`infra/grafana/dashboards/judge.json`), with these panels:
  - jobs/sec per worker (stacked)
  - requests/sec per API replica
  - queue depth
  - p50/p95 time to verdict
  - lease takeovers, duplicate commits, reconciler re-queues
  - Debezium lag
- [x] **Leaderboard page:** a minimal HTML page that connects over WebSocket and renders the sorted set live.

### A.3 Demo-mode configuration

The production timings (90 s lease, 30 s container limit) make recovery too slow to watch
live. They are environment variables; the demo values are in `.env.demo`. Use them for
every compose command in the demo shell: `export COMPOSE_ENV_FILES=.env.demo` (or
`.env,.env.demo` if you have your own `.env`).

| Setting | Production | Demo |
|---|---|---|
| `CONTAINER_TIMEOUT_SECONDS` | 30 | 10 |
| `LEASE_SECONDS` | 90 | 30 (first planned as 20, but the worker refuses to start unless the lease exceeds the container timeout + a 15 s start-up margin, so at least 26) |
| `RECONCILER_INTERVAL_SECONDS` | 30 | 5 |
| `RECONCILER_GRACE_SECONDS` (after lease expiry) | 30 | 5 |
| `RECONCILER_PENDING_AGE_SECONDS` | 120 | 10 |
| `WORKER_CONCURRENCY` | 4 | 2 (4 workers x 2 = 8 physical cores) |
| `RATE_LIMIT_IP_PER_MIN` / `_BURST` | 30 / 30 | 100000 (the load comes from one IP; the per-user limit stays for Step 7) |

The invariant still holds: **lease > container timeout + start-up**, so slow jobs are never re-queued.

### A.4 Laptop setup

- **Everything is local** (`ARCHITECTURE.md` §7): Postgres is the `postgres:16` container with `-c wal_level=logical`, and Redis is the local primary + replicas + Sentinels. No cloud accounts are needed, and there's no network latency in the numbers.
- **Docker socket path gotcha:** workers start sandbox containers through the host's Docker socket (`/var/run/docker.sock`). The host's daemon resolves the `-v` paths on the **host**. Bind-mount the job directory at the **same absolute path** on the host and inside the worker, for example `- /tmp/judge-jobs:/tmp/judge-jobs`, and have the worker write there. Otherwise sandboxes start with empty files.
- **Resources:** about 4–5 GB of RAM for the full stack (Kafka + Kafka Connect are the largest), plus 128 MB per running sandbox. 16 GB of RAM is comfortable. Close other heavy apps before presenting.
- **Pre-pull every image** (`docker compose pull`, and build `contest-judge`) so nothing downloads during the demo.

### A.5 Compose layout

Set `name: judge` in `docker-compose.yml` so container names are predictable (`judge-worker-1`, …), and put every service on one network, `judge-net`.

| Service | Replicas | Notes |
|---|---|---|
| `nginx` | 1 | Port 8080 → `api` replicas, round-robin |
| `api` | 3 | Stateless |
| `worker` | 1–4 | Host Docker socket + shared job directory mounted |
| `redis-primary`, `redis-replica-1/2` | 3 | AOF on, `noeviction` |
| `sentinel-1/2/3` | 3 | Quorum 2 |
| `postgres` | 1 | `postgres:16`, `wal_level=logical`, data on a named volume |
| `kafka` | 1 | KRaft mode |
| `kafka-connect` | 1 | Debezium Postgres connector + outbox router |
| `leaderboard` | 1 | Kafka consumer + WebSocket server |
| `reconciler` | 1 | Advisory lock, so extra copies are harmless |
| `prometheus`, `grafana`, `jaeger` | 1 each | Grafana dashboard provisioned from a file |

---

## Part B — Pre-flight (10 minutes before presenting)

```bash
export COMPOSE_ENV_FILES=.env.demo                 # demo timings (§A.3), in every demo shell
docker compose up -d --scale api=3 --scale worker=4
docker compose ps                                  # everything "running"/"healthy"
curl -s localhost:8080/healthz                     # through Nginx
curl -s localhost:8083/connectors/judge-outbox/status | jq .connector.state   # "RUNNING"
```

- [ ] Reset data: `npm run reset -- --yes` (truncates `submission_log`, `submissions`, `event_outbox`; clears the queue and the `leaderboard:*`, `analytics:*`, `rl:*` keys). Or keep the data: `run-all.sh` and `verify --since` only look at the run's window.
- [ ] Open the browser tabs: Grafana (http://localhost:3002, the dashboard is the home page), Jaeger (http://localhost:16686), leaderboard page (http://localhost:8080/leaderboard).
- [ ] Open the terminals: (1) load test, (2) chaos commands, (3) `docker compose logs -f sentinel-1 reconciler`.
- [ ] Do one dry submission and check it reaches the leaderboard.

---

## Part C — Demo runbook (about 6–8 minutes)

**The whole runbook as one command:** `npm run demo` (`scripts/chaos/run-all.sh`) runs the
load and Steps 1–7 in order, then Part D, and prints each step's measured number at the
end. The commands below are the same scripts, one at a time. Each script looks up its
target container (the Redis primary moves after every failover), so no container
names are hard-coded.

Start a steady background load and keep it running through every step. 2 submits/s is
about half of what 4 workers x 2 sandboxes judge on this laptop: the queue grows with 1
worker and drains with 4.

```bash
python load_test.py --rate 2 --duration 330 --quiet
```

### Step 1 — Work is spread across replicas (1 min)

```bash
scripts/chaos/show-spread.sh 30    # submits per API replica, verdicts per worker, judgedBy spread
```

**Show:** that output (the load test also prints the `X-Served-By` / `judgedBy` spread at the end). In Grafana, the stacked "Jobs/sec per worker" panel has 4 bands and "Requests/sec per API replica" has 3.

**Say:** "Nginx spreads requests over 3 stateless API servers. All 4 workers pull from one shared Redis queue, and BullMQ makes sure each job is handed to one worker at a time."

### Step 2 — Horizontal scaling (1.5 min)

```bash
scripts/chaos/scale-workers.sh 1 40    # watch the queue grow
scripts/chaos/scale-workers.sh 4 40    # it drains
```

**Show:** throughput and queue depth in Grafana. With 1 worker the queue grows; with 4 it drains.

**Say:** "Throughput scales with workers until the laptop's CPU is the limit. That flattening is the hardware, not the design. On separate machines it would keep scaling."

### Step 3 — A worker crashes mid-judge (1 min)

```bash
scripts/chaos/kill-worker.sh 2 5    # SIGKILL worker #2 mid-judge, restart it after 5 s
```

**Show:** that worker's band in Grafana drops to zero. About 30 s later (the demo lease), "Lease takeovers" ticks up, and the jobs it held finish on other workers. The script prints the recovery time.

**Say:** "The dead worker's jobs were claimed with a lease in Postgres. When the lease expired, another worker took over. Nothing was lost, and the restart is safe because the result commit is idempotent."

(The script has already started it again.)

### Step 4 — Zombie worker: duplicate runs are harmless (1.5 min)

```bash
scripts/chaos/pause-worker.sh 3    # freeze worker #3 mid-job for lease + 10 s (40 s), then unpause
```

**Show:** "Duplicate commits absorbed" ticks up while every held submission still has exactly one event (the script checks it). In the worker's log: `duplicate run: commit_result returned false (already DONE), result discarded`.

**Say:** "This is the classic zombie: a node that's paused, partitioned or in a long garbage-collection pause, and wakes up thinking it still owns the job. Another worker already finished it. The commit is conditional (`WHERE status <> 'DONE'`), so the late commit changes nothing and emits no second event."

### Step 5 — Redis primary fails over (1 min)

```bash
scripts/chaos/kill-redis-primary.sh 10    # asks Sentinel for the current primary, kills it
```

**Show:** the Sentinel terminal prints `+switch-master` within a few seconds (the script prints the time). Queue depth stalls briefly in Grafana, then keeps moving. The script then waits until every worker claims new jobs (`ALL WORKERS JUDGING again …`) and names any worker its fetch watchdog restarted.

**Say:** "Sentinel promoted a replica and the workers reconnected. Replication is asynchronous, so the last second of jobs may be lost. The reconciler finds those rows still `PENDING` in Postgres and re-queues them. The first rehearsal found that a worker idle at the moment of the failover can keep a dead connection and never fetch again (a BullMQ/ioredis interaction), so each worker now watches for 'jobs waiting, I take none' and restarts itself."

### Step 6 — Kafka goes down; judging doesn't care (1.5 min)

```bash
scripts/chaos/stop-kafka.sh 60    # stops Kafka for 60 s, starts it, prints the catch-up time
```

**Show:**
- The leaderboard page freezes, but Grafana shows workers still judging at full rate.
- The status endpoint still returns fresh verdicts.
- Replication-slot backlog growing:

  ```sql
  select slot_name,
         pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) as backlog
  from pg_replication_slots;
  ```

**Show:** Debezium lag spikes, then drains, and the leaderboard jumps to the correct state (measured: every event consumed ~12 s after Kafka is back, `docs/benchmarks.md` Phase 4).

**Say:** "Kafka is only on the events path. Results and events are committed together in Postgres, and Debezium reads them from the change log once Kafka is back. That's the transactional outbox. It's also why I didn't use Debezium to feed the job queue: then this outage would have stopped judging."

### Step 7 — Rate limiting holds across replicas (30 s)

```bash
scripts/rate-limit-burst.sh 20     # 20 submits from one (random, numeric) user id, through Nginx
```

**Show:** the accepted count equals the bucket size (e.g. 3 × `202`, 17 × `429`), and the requests landed on all 3 API replicas.

**Say:** "Each replica checks the same token bucket in Redis using an atomic Lua script. A per-process limiter would have let this user through 3 times over."

### Step 8 (optional) — Network trouble

Not built: it needs the `NET_ADMIN` capability and `iproute2` in the worker image, and
isn't part of `run-all.sh`. Sketch:

```bash
docker exec judge-worker-1 tc qdisc add dev eth0 root netem delay 200ms loss 5%
# ...watch retries/backoff in logs and p95 in Grafana...
docker exec judge-worker-1 tc qdisc del dev eth0 root
```

### Step 9 (optional, Phase 6) — Hotfix mid-load with Kubernetes (2 min)

Needs the workers on the local k3d cluster, on v1 (`scripts/k8s-up.sh v1`; it stops the
Compose workers). `k8s-up.sh` builds the image from the working tree, so check out the
code to deploy before each command (for the recorded hotfix: v1 = `f003046^`, before the
version-skew fix; v2 = `f003046` or later). Load running as usual. Second terminal:

```bash
kubectl get pods -L version -w         # leave it on screen
scripts/k8s-up.sh v2                   # builds the working tree, then rolls it out
```

**Show:** pods replaced one at a time (and the Grafana panels below). A v1 pod goes `Terminating` and finishes its
running jobs (`Completed`); its v2 replacement sits at `Running 0/1`, logging "waiting for
1 draining worker pod", until the cores are free, then `1/1`. Judging carries on; the
worker logs carry `"version":"v1"` / `"version":"v2"`. Then `npm run verify`.

**Say:** "I simulated a mid-contest hotfix: a real bug, where a worker that didn't know a
problem gave a permanent wrong verdict instead of retrying. Kubernetes replaces the
workers one at a time, each finishing its jobs first, and the worker's capacity check
makes the new one wait so the machine never runs more sandboxes than cores. Measured:
200 of 200 judged, 0 lost, both versions judging side by side for 33 s."

**If asked "couldn't Compose do this?":** yes, and at this load it did just as well
(`docs/benchmarks.md`, Phase 6): Kubernetes makes it one declarative command, not faster.

In Grafana, the **Kubernetes** row at the bottom shows the handover: "Jobs/sec by worker
version" moves from v1 to v2, and "Worker pods vs. KEDA target" shows the pods per version.

---

## Part D — Proof: the verification script (1 min, the most important screen)

Stop the load test, wait for the queue to drain, then run `npm run verify` (add
`-- --since <start of the run>` to check only the run's submissions; `run-all.sh` does).
That script runs the queries below (the real ones are in `scripts/verify.ts`) and prints
a pass/fail line for each.

```sql
-- 1. Nothing lost: every submission reached a terminal state
select count(*) as not_terminal
from submission_log where status not in ('DONE', 'FAILED');                 -- expect 0

-- 2. Best scores are correct (recompute the best from every verdict)
with expected as (
  select distinct on (user_id, problem_id)
         user_id, problem_id, score, instructions
  from submission_log
  where status = 'DONE' and score > 0
  order by user_id, problem_id, score desc, instructions asc
)
select count(*) as mismatches
from expected e
full join submissions s using (user_id, problem_id)
where e.score is distinct from s.score
   or e.instructions is distinct from s.instruction_count;                  -- expect 0

-- 3. Exactly one event per judged submission
select count(*) as bad_event_counts from (
  select l.id
  from submission_log l
  left join event_outbox o on o.payload->>'submissionId' = l.id::text
  where l.status = 'DONE'
  group by l.id
  having count(o.id) <> 1
) t;                                                                        -- expect 0

-- 4. Duplicates happened, and were absorbed
select count(*) filter (where attempts > 1) as resubmitted_or_taken_over
from submission_log;                                                        -- expect > 0 after Steps 3–5
```

5. **Leaderboard matches the database:** the script reads `ZREVRANGE leaderboard:top-k-frequent 0 -1 WITHSCORES`, recomputes the expected rank value from `submissions`, and compares the two.
6. **Every event was consumed:** the leaderboard and analytics consumer groups have committed every message on `submission.judged` (lag 0). Check 5 alone can pass with a dead consumer, when the events it missed don't beat anyone's best.

**Expected output** (format of `scripts/verify.ts`; numbers illustrative):

```
verify (submissions since 2026-12-13T10:00:00.000Z)
✔ 663/663 submissions reached DONE or FAILED                    (0 lost or stuck; DONE 663)
✔ best scores match the recomputed maximum                      (0 mismatches)
✔ every DONE submission has exactly 1 event, every other none   (0 wrong; judged in the last 7 days)
✔ Redis leaderboard matches the submissions table               (0 differences in 640 entries; waited 0.0 s)
✔ Kafka consumers have applied every event                      (lag leaderboard=0 analytics=0; waited 0.0 s)
ℹ 31 submissions were retried or taken over (max 3 claims) — 0 duplicate results
PASS: all checks hold
```

**Say:** "Starting containers proves nothing. This is the part that matters: after all of that, the results are exactly what they would have been with nothing going wrong."

---

## Part E — Recording for the README and resume

- **Record the full run once** with OBS or `peek`: Grafana on one half of the screen, chaos terminal on the other. Cut a 60–90 s GIF of Steps 1, 3, 6 and Part D for the README.
- **Screenshots to keep:**
  - the Grafana dashboard during Step 2
  - the Jaeger trace of one submission
  - the verification output
- **Numbers to note down for the resume** (rehearsal 4, the final code, 2026-12-13; details in `docs/benchmarks.md` Phase 5):

  | Measurement | Value |
  |---|---|
  | Throughput, 1 worker → 4 workers (submissions/min) | 211 → 291–300 (Phase 3; the laptop's CPU is the limit past 2 workers) |
  | p95 time to verdict under load | 47.4 s through the full chaos run (p50 4.2 s) |
  | Recovery time after a worker crash (demo lease) | 48.2 s (lease 30 s; 38–52 s over rehearsals 2–4) |
  | Redis failover time (`+switch-master`) | 6.7 s (all workers claiming again at 48.5 s) |
  | Leaderboard catch-up time after the Kafka outage | 16.3 s after a 60 s outage (82 judged meanwhile) |
  | Submissions lost / mismatched scores across all chaos steps | 0 / 0 (661 submissions, all 5 `verify` checks pass) |

---

## Part F — Handling "but it's all one laptop"

**Honest answer:** every service runs in its own container, with its own process and network namespace, and they fail independently. So the coordination, failover and recovery shown are real. What one laptop can't show is independent hardware, or real network latency and partitions between machines. Step 8 approximates those.

**Going further (optional):** run 2 extra workers on a second machine, such as a friend's laptop or a small cloud VM, joined over **Tailscale** and pointed at the laptop's Redis and Postgres:

```bash
# on the second machine
REDIS_SENTINELS=<laptop-tailscale-ip>:26379 DATABASE_URL=postgres://…@<laptop-tailscale-ip>:5432/postgres \
  docker compose -f docker-compose.worker.yml up -d --scale worker=2
```

The design needs no changes: workers only need network access to Redis and Postgres. In Grafana, the jobs-per-worker panel then shows workers from two different hosts.

---

## Rehearsal checklist

- [x] Full run-through end to end at least twice, timed (target ≤ 8 min). Rehearsal 1: 21 min (found the Redis-failover worker wedge); rehearsal 2: 6.8 min; rehearsal 3: 15.5 min (found the dead leaderboard client); rehearsal 4: 6.4 min, clean.
- [ ] Each chaos step recovers within the time you say out loud.
- [x] `npm run verify` passes after a full chaos run.
- [ ] A fallback recording is ready in case the live demo misbehaves.
- [ ] Data is reset and containers are healthy right before you present.
