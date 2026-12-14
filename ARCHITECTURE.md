# Distributed Code Judge — Target Architecture

This document describes the **target** architecture for evolving the GDG contest judge
from a single-node system (API on Vercel + BullMQ worker + Supabase + Upstash Redis) into a
horizontally scalable, fault-tolerant distributed backend that runs **fully locally** with
Docker Compose (§7). Every component below exists to solve a specific
problem; the "Why" and "Alternatives considered" sections record those decisions, and
[§4](#4-failure-cases-and-how-the-design-handles-them) lists every failure case the design
handles.

> **Status:** built through Phase 5. `README.md` gives the overview, the demo numbers and how to run it.
> Phases are tracked in [§9 Roadmap](#9-roadmap).

---

## 1. Goals

| Goal | What it means concretely |
|---|---|
| **Horizontal scale** | Run N API instances and N worker nodes against shared infrastructure; throughput grows with node count. |
| **Coherent results** | Concurrent submissions from many nodes never corrupt a contestant's best score, regardless of ordering or duplicate execution. |
| **No lost submissions** | An accepted submission is eventually judged (or explicitly marked `FAILED`) even if Redis, a worker, Kafka or a network link fails mid-flight. |
| **No lost events** | Every judged submission eventually reaches the leaderboard, even if Kafka or a process crashes. |
| **Deterministic judging** | The same code gets the same verdict and score on any node, under any load. |
| **Fairness & protection** | One user (or a bot) can't flood the system; overload is rejected explicitly instead of silently growing latency. |
| **Observability** | Every submission is traceable end-to-end; throughput, latency, lag and failure rates are measurable. |

---

## 2. Architecture Diagram

![Architecture diagram](docs/architecture.png)

**How to read it:**
- Solid arrows are the normal path of a submission, numbered ①–⑧ in order.
- The dotted arrows ⑨ are the recovery path: the reconciler queries Postgres for submissions stuck in `PENDING`, or in `RUNNING` with an expired claim, and puts them back on the queue. "Stuck" means older than the lease (90 s, longer than any judge run) plus a 30 s grace period, so slow jobs are never re-queued.
- "×N" means several identical replicas.
- Colours mark the layer: **purple** = entry, **blue** = storage, **orange** = processing, **green** = events, **grey** = observability.
- **Workers run in Docker Compose, or as Kubernetes pods on a local k3d cluster** (Phase 6). On Kubernetes, a new worker version is a rolling update, one pod at a time, each draining its jobs first, and KEDA scales the pods from 0 to 4 on the queue depth the reconciler reports to Prometheus (§3.6, Autoscaling; §7.3). Either way each submission gets one Docker sandbox, in which a trusted parent runs every test in a fresh child process and measures it from outside (§3.6 rule 4).
- **Workers never talk to Kafka directly.** They write the result *and* the event to Postgres in one transaction. Debezium reads the committed event from Postgres's change log (the write-ahead log, WAL) and publishes it (§3.8).
- **Debezium is only on the events path, never on the judging path.** If it's down, judging continues and only the leaderboard lags. §6.1 explains why it isn't used to feed the job queue.
- Observability is on no judging path: every service sends metrics to Prometheus (Grafana dashboards) and traces to Jaeger (§3.11). Prometheus is on one control path, KEDA's scaling: if it (or the reconciler's gauge) is down, KEDA falls back to 4 workers after 3 failed checks.

<details>
<summary>Mermaid source (also in <code>docs/architecture.mmd</code>)</summary>

```mermaid
flowchart TB
    NG["Nginx load balancer<br/><i>clients enter here</i>"] --> API["API servers ×N<br/>(stateless)"]
    REC["Reconciler<br/><i>background job</i>"]

    PG[("Postgres<br/>submission_log<br/>submissions<br/>event_outbox")]
    Q[("Redis + Sentinel<br/>BullMQ queue<br/>rate-limit buckets<br/>leaderboard sets")]

    API -- "① rate limit" --> Q
    API -- "② save PENDING" --> PG
    API -- "③ enqueue" --> Q
    REC -. "⑨ query stale rows<br/>(old PENDING, lease + grace expired)" .-> PG
    REC -. "re-enqueue" .-> Q

    Q -- "④ pull job" --> W["Workers ×N<br/><i>Docker Compose containers, or<br/>Kubernetes pods (local k3d cluster)</i>"]
    W -- "run" --> SB["Docker sandbox, one per submission<br/>trusted parent: CPU time, limits, checks<br/>→ fresh child process per test"]
    W -- "⑤ claim (RUNNING)<br/>⑥ commit result + event<br/>(one transaction)" --> PG
    PG -- "⑦ change log (WAL)" --> DBZ["Debezium<br/>outbox connector<br/><i>Kafka Connect</i>"]
    DBZ -- "publish" --> K[["Kafka<br/>submission.judged"]]

    K -- "⑧ consume" --> LS["Leaderboard service"]
    K --> AN["Analytics / audit"]
    LS -- "ZADD GT" --> Q
    LS -- "live updates" --> V["Contestants' browsers"]

    KEDA["Kubernetes (local k3d)<br/><i>rolling updates: one pod at a time<br/>KEDA: 0–4 pods on queue depth</i>"]
    W -. "managed by" .- KEDA

    subgraph OBS["Observability: watches everything, on no judging path"]
        PROM["Prometheus<br/><i>scrapes every /metrics: Compose replicas<br/>via Docker, Kubernetes pods via the API server</i>"]
        GRAF["Grafana<br/>demo dashboard"]
        JAE["Jaeger<br/><i>one trace per submission:<br/>API → worker → outbox → Kafka → leaderboard</i>"]
        PROM --> GRAF
    end

    classDef entry fill:#f3e8ff,stroke:#9333ea,color:#1f1f1f
    classDef store fill:#e0f2fe,stroke:#0284c7,color:#1f1f1f
    classDef proc fill:#ffedd5,stroke:#ea580c,color:#1f1f1f
    classDef events fill:#dcfce7,stroke:#16a34a,color:#1f1f1f
    classDef obs fill:#f1f5f9,stroke:#64748b,color:#1f1f1f
    class NG,API entry
    class PG,Q store
    class W,SB,REC,DBZ,KEDA proc
    class K,LS,AN,V events
    class PROM,GRAF,JAE obs
```

</details>

To re-render the PNG after editing `docs/architecture.mmd`:

```bash
npx mmdc -i docs/architecture.mmd -o docs/architecture.png -s 2 -b white
```

(If mmdc says it can't find `chrome-headless-shell`, run `npx puppeteer browsers install chrome-headless-shell` once.)

### Request lifecycle

The numbers match the diagram.

1. **Check rate limit.** The API checks the queue depth (global backpressure, `503`), then runs an atomic Lua token-bucket check in Redis per IP and per user (`429`) (§3.3).
2. **Save as PENDING.** The API inserts a `PENDING` row into `submission_log`. The client's `Idempotency-Key` is stored with it, so a retried request returns the same submission instead of creating a second one. From this point on, the submission cannot be lost.
3. **Enqueue.** The API adds a BullMQ job with `jobId = submission_log.id` and returns `202 { submissionId }`.
4. **Pull job.** A worker takes the job from the queue.
5. **Claim.** The worker calls `claim_submission`, which moves the row to `RUNNING` with a **lease** (a claim that expires at `lease_until`). If the row is already `DONE`, the worker skips it. If another worker holds a live lease, the worker backs off and retries later.
6. **Judge and commit.** The worker runs the code in a locked-down Docker container, then calls `commit_result`. In **one Postgres transaction** that function:
   - marks the row `DONE` (only if it isn't `DONE` already)
   - updates the best score
   - inserts a `submission.judged` event into `event_outbox`

   If another run already committed, the function changes nothing and emits no event.
7. **Publish.** Debezium reads the new `event_outbox` row from Postgres's change log and publishes it to Kafka. There's no polling, and nothing for the worker to retry.
8. **Update leaderboard.** The leaderboard service consumes the event, updates the Redis sorted set, and pushes the change to browsers.
9. **Recover.** The reconciler periodically finds rows stuck in `PENDING`, or `RUNNING` with an expired lease, and re-enqueues them.

---

## 3. Components

### 3.1 Nginx load balancer
**What:** Reverse proxy that spreads requests across API replicas (round-robin, with health checks).

**Why:** API instances are stateless, so any instance can serve any request. The load balancer lets you add or remove API replicas without changing clients, and it's the single entry point used for TLS and request-size limits.

**Alternatives considered:** A cloud load balancer or Kubernetes Ingress. Both are equivalent here; Nginx keeps the project runnable locally with Docker Compose.

**As built (`infra/nginx/nginx.conf`):**
- **Upstream name in a variable** (`set $api_backend http://api:3000; proxy_pass $api_backend;`) with Docker's DNS (`resolver 127.0.0.11 valid=5s`): Nginx resolves `api` at request time and spreads requests over every replica address, so `--scale api=N` and rebuilt containers need no reload. Spread measured even (200 / 198 / 202 over 600 requests).
- **Why not an `upstream` block** (`server api:3000 resolve`, the first version): it also re-resolves at runtime, but more slowly. Three trials each: after recreating all 3 APIs, new replicas got traffic after 9.5 – 9.6 s with the block vs 3.9 – 4.0 s with the variable; after removing all APIs and creating new ones, 16.5 – 17.1 s vs 11.1 – 11.7 s, with a third as many `502`s (27 vs 81) in the window when no API existed. In one earlier rebuild the block kept a removed container's address for ~25 s.
- **Given up with the variable form:** keepalive connections to the replicas (each proxied request opens a new TCP connection on the Docker network) and passive health-check memory (a dead address costs one `proxy_connect_timeout`, 500 ms, then the next replica is tried). Active health checks are an Nginx Plus feature either way.
- `proxy_next_upstream error timeout non_idempotent`: when a replica dies, the request, `POST /api/submit` included, is resent to another one. Resending a POST is safe only because submits carry an `Idempotency-Key` (§3.2): if the dead replica had already saved the row, the resend returns the same `submissionId`. Measured: killing one of 3 replicas during 150 submits gave 150 × `202` (with both configs; with the variable form the slowest request took 0.5 s, one connect timeout).
- The API sets `X-Served-By: <hostname>` and trusts one proxy hop (`TRUST_PROXY=1`) for the client address used by the per-IP limit.

---

### 3.2 API tier (Express, stateless)
**What:** Validates the payload, applies rate limits, writes the `submission_log` row, enqueues the job, and serves the status endpoint.

**Why stateless:** All state lives in Redis or Postgres, so replicas are interchangeable and can scale horizontally. The status endpoint reads from `submission_log` (Postgres), not BullMQ job data, so results stay visible even if Redis is wiped.

**Idempotent submit:** Clients send an `Idempotency-Key` header (a UUID generated per submission attempt). The insert uses `on conflict (user_id, idempotency_key) do nothing returning id`, so a client that retries after a timeout gets the original `submissionId` back.

**Guards:**
- `express.json({ limit: '64kb' })` and a maximum code length.
- `problemId` must exist in the problem registry.

---

### 3.3 Distributed rate limiter (Redis + Lua token bucket)
**What:** A token bucket per key, stored in Redis and updated by one Lua script (`src/api/rateLimit.lua`) so the check and the token deduction happen atomically. It guards `POST /api/submit` only: status polls are cheap reads and a client polls many submissions at once.

**Where the buckets live:** in the same Sentinel-managed Redis as the queue, under `rl:*` keys, on a connection of their own with a `RATE_LIMIT_TIMEOUT_MS` (100 ms) command timeout and no offline queue. Bucket state is disposable (a lost bucket just starts full again), so a separate Redis would add a container without solving a real problem. The timeout matters more than the separation: without it, a frozen Redis would hang every submit instead of failing open.

**Why distributed:** With 3 API replicas, a per-process limiter lets each user through at **3× the intended rate**. The counters have to live in shared storage, and the check has to be atomic so two replicas can't both spend the user's last token.

**Layers:**

| Key | Example limit | Purpose |
|---|---|---|
| `rl:user:{user_id}` | 5 submissions/min, burst 3 | Fairness between contestants |
| `rl:ip:{ip}` | 30 requests/min | Stops one client from faking many user IDs |
| Global, tied to queue depth | `503` while waiting ≥ `QUEUE_MAX_WAITING` (1000) | **Backpressure:** reject with `Retry-After` instead of an unbounded backlog |

Layers run in the order global → IP → user, so a request rejected by one layer spends no token in the next. Per-user and per-IP rejections are `429`; backpressure is `503` (the server is overloaded, not the client misbehaving). The waiting count (`getWaitingCount()`) is read at most once per second (`QUEUE_DEPTH_CACHE_MS`) and shared between concurrent requests. The bucket script uses Redis's clock (`TIME`), so clock skew between API replicas doesn't matter; it is loaded with `SCRIPT LOAD` and called with `EVALSHA`, reloading on `NOSCRIPT` (a freshly promoted primary may not have it). Behind Nginx the client address comes from `X-Forwarded-For` (Express `trust proxy` = 1 hop).

**Algorithm choice:**
- **Fixed window:** simple, but allows 2× bursts at the window boundary. Rejected.
- **Sliding-window log:** exact, but stores one entry per request, so memory grows with traffic. Rejected.
- **Token bucket:** O(1) memory per key, allows bounded bursts, one atomic Lua call. **Chosen.**

**Failure mode:** If Redis is unreachable, per-user and per-IP limits **fail open** within 100 ms: a contest shouldn't stop because the limiter is down. The global backpressure limit **fails closed**, to protect the workers, but not instantly: it keeps using the last known queue depth for `QUEUE_DEPTH_STALE_MS` (10 s), longer than a Sentinel failover (~6 s measured in Phase 2), and only then rejects with `503`. Without that window, every failover would turn submits into `503`s and undo §4.1's "Redis down at submit → still `202`" for short outages; a long outage still fails closed.

**Response headers:** `X-RateLimit-Remaining` and `Retry-After`.

---

### 3.4 Postgres (source of truth)
Postgres holds three tables. Everything else (Redis queue, Kafka topic, leaderboard) can be rebuilt from them.

```sql
-- Every accepted submission, written BEFORE it is enqueued.
create table submission_log (
  id               uuid primary key default gen_random_uuid(),
  user_id          bigint not null,                   -- matches submissions.user_id
  problem_id       text not null,
  idempotency_key  text not null,
  code             text not null,
  language         text not null,
  status           text not null default 'PENDING',  -- PENDING | RUNNING | DONE | FAILED
  verdict          text,
  score            numeric,
  instructions     bigint,
  error            text,
  attempts         int not null default 0,            -- how many times a worker claimed it
  worker_id        text,                              -- who holds the current lease
  lease_until      timestamptz,                       -- claim expires at this time
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (user_id, idempotency_key)
);
create index on submission_log (status, updated_at);

-- Best result per contestant per problem (existing table).
-- submissions (user_id, problem_id, score, instruction_count), unique (user_id, problem_id)

-- Events to publish to Kafka (transactional outbox, read by Debezium).
-- Column names follow Debezium's Outbox Event Router defaults.
create table event_outbox (
  id             uuid primary key default gen_random_uuid(),
  aggregatetype  text not null default 'submission',
  aggregateid    text not null,                       -- user_id → Kafka message key (partition)
  type           text not null default 'submission.judged',
  payload        jsonb not null,
  created_at     timestamptz not null default now()
);
-- Debezium reads inserts from the WAL, so rows need no "sent" flag.
-- They're kept 7 days for audit and debugging, then deleted.
```

**Status transitions:**

```
PENDING ──claim──► RUNNING ──commit──► DONE
   ▲                  │
   └──release (infra  ├──retries exhausted / attempts cap──► FAILED
      error) / lease  │
      expiry ─────────┘
```

`DONE` is final. `FAILED` rows can be claimed again when the DLQ is replayed after a fix, and a late successful run may still move `FAILED` to `DONE`, because a real verdict is better than giving up.

**Why Postgres is the source of truth:** Redis is fast but not durable enough to be the record. With every submission in `submission_log`, **Redis becomes a delivery mechanism that can always be rebuilt from Postgres.** If Redis loses jobs (crash, failover, or eviction), nothing is lost: the rows are still `PENDING`, and the reconciler re-enqueues them.

**Connections:** Services use the `pg` Node driver with a connection pool, talking to Postgres directly (no PostgREST/`supabase-js`). The reconciler keeps one dedicated long-lived connection, because its session-level advisory lock belongs to that connection (§7.2).

**Cost:** One extra insert per submission, about 1–5 ms against the local Postgres container. That's small next to judging time (0.5–30 s per submission). Measure the overhead with the load test (see §8).

---

### 3.5 Redis + BullMQ (job queue), with Redis Sentinel
**What:** BullMQ job queue `code-submissions` on Redis. Sentinel runs one primary and two replicas with automatic failover.

**Why BullMQ:** Judging is a **job queue** workload: each submission must be processed once, takes seconds, and can fail. BullMQ provides:
- each job delivered to one worker at a time, using atomic Lua scripts
- **stall detection** (if a worker crashes, its job lock expires and the job is re-run)
- retries with exponential backoff
- a failed-job set that works as a dead-letter queue (DLQ)
- deduplication by `jobId`: adding a job whose id already exists in Redis is ignored

**Job options:** `jobId: submissionId`, `attempts: 5`, `backoff: { type: 'exponential', delay: 5000 }`, worker `maxStalledCount: 2`.

**Why Sentinel:** Removes Redis as a single point of failure. ioredis supports Sentinel natively: clients are given the Sentinels, never a Redis host, ask them for the current primary, and reconnect on `+switch-master`. Nodes and Sentinels announce compose service names rather than IPs, so a restarted container is still recognised. Replication is asynchronous, so a failover can drop the last few writes; the reconciler (§3.9) covers that.

**Required Redis config:**
- `appendonly yes`, `appendfsync everysec`: jobs survive restarts, with at most about 1 s of loss.
- `maxmemory-policy noeviction`: **required by BullMQ.** When memory is full, Redis rejects writes loudly instead of silently evicting jobs.

**Retention:** `removeOnComplete: { age: 3600 }` and `removeOnFail: { age: 86400 }`. Results live in Postgres, so Redis memory stays bounded.

**Why not Kafka for the job queue?**
- Kafka is a partitioned log. A consumer processes its partition in order, so one 30 s time-limit job **blocks everything behind it in that partition**.
- Parallelism is capped at the partition count.
- Kafka has no built-in per-job ack, retry delay, DLQ, or stall detection; all of that would have to be built by hand.

Kafka is used where it fits: fan-out of result events (§3.7).

---

### 3.6 Worker tier (BullMQ workers + Docker sandboxes)
**What:** N worker processes on M nodes. Each worker pulls jobs, claims the submission, runs the contestant's code in a single-use, locked-down container, and commits the result.

**Correctness rules:**

1. **Claim with a lease before judging.** The lease makes sure only one worker judges a submission at a time, and lets another worker take over if the holder dies:

   ```sql
   create or replace function claim_submission(p_id uuid, p_worker text, p_lease_seconds int)
   returns text language plpgsql as $$
   declare v_status text; v_lease timestamptz;
   begin
     select status, lease_until into v_status, v_lease
       from submission_log where id = p_id for update;
     if not found then return 'MISSING'; end if;

     if v_status in ('PENDING', 'FAILED') or (v_status = 'RUNNING' and v_lease < now()) then
       update submission_log
          set status = 'RUNNING', attempts = attempts + 1, worker_id = p_worker,
              lease_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
        where id = p_id;
       return case when v_status = 'RUNNING' then 'TAKEN_OVER' else 'CLAIMED' end;
     end if;
     return v_status;  -- 'DONE' → skip, 'RUNNING' → lease held
   end $$;
   ```

   - `CLAIMED` → judge it.
   - `TAKEN_OVER` → judge it, like `CLAIMED`; the previous holder's lease had expired (it died, froze or was cut off). Reported separately so takeovers can be counted (`lease_takeovers_total`, migration `0007`).
   - `DONE` → another run already finished. Complete the BullMQ job without doing anything.
   - `RUNNING` (someone else's live lease) → `LeaseHeld`: the worker moves the job to BullMQ's delayed set until `lease_until` + 1 s. By then the holder has either finished (`DONE`) or its lease has expired (claimable). This uses no retry attempt: plain exponential backoff (5 + 10 + 20 + 40 = 75 s) would end before a 90 s lease and spend attempts meant for infrastructure errors, marking a healthy submission `FAILED`. Clock skew between a worker and Postgres only shifts when the retry happens; the claim itself decides with Postgres `now()`.

   **Lease holder:** `worker_id` is `hostname:pid:<random>`, chosen at start-up. The hostname and pid tell apart processes on different machines and on one machine; the random part tells apart a restarted container from the one that died, since it keeps both its hostname and (in a container) its pid. Without it, the restarted worker could release a lease it never took.

   **Lease length:** `LEASE_SECONDS` (default 90 s), passed in by the worker so it lives in config rather than in SQL (the demo uses 30 s: `.env.demo`). It must be longer than the worst-case judge time (30 s container limit + container start + DB writes). Judging is hard-bounded by the container timeout, so the lease never needs renewing. The worker refuses to start unless `LEASE_SECONDS` exceeds `CONTAINER_TIMEOUT_SECONDS` plus a start-up margin. The lease uses Postgres's `now()`, a single clock, so clock skew between worker machines doesn't matter.

2. **Commit the result, the best score and the event in one transaction.**

   ```sql
   create function commit_result(p_id uuid, p_verdict text, p_score numeric,
                                 p_instr bigint, p_error text)
   returns boolean language plpgsql as $$
   declare v_row submission_log;
   begin
     update submission_log
        set status = 'DONE', verdict = p_verdict, score = p_score,
            instructions = p_instr, error = p_error,
            lease_until = null, updated_at = now()
      where id = p_id and status <> 'DONE'          -- first commit wins
     returning * into v_row;

     if not found then return false; end if;        -- duplicate run: change nothing, emit nothing

     if p_score > 0 then                            -- atomic max-merge of the best score
       insert into submissions (user_id, problem_id, score, instruction_count)
       values (v_row.user_id, v_row.problem_id, p_score, p_instr)
       on conflict (user_id, problem_id) do update
         set score = excluded.score, instruction_count = excluded.instruction_count
         where excluded.score > submissions.score
            or (excluded.score = submissions.score
                and excluded.instruction_count < submissions.instruction_count);
     end if;

     insert into event_outbox (aggregateid, payload)
     values (v_row.user_id::text, jsonb_build_object(
       'submissionId', v_row.id, 'userId', v_row.user_id, 'problemId', v_row.problem_id,
       'verdict', p_verdict, 'score', p_score, 'instructions', p_instr,
       'judgedAt', now()));
     return true;
   end $$;
   ```

   A Postgres function runs as one transaction, so this replaces the current read-then-write code (a race between concurrent writers) and the separate Kafka publish (a dual write). Workers call it with `select commit_result(…)` over their `pg` connection.
   - **Max-merge:** the best score ends up the same whatever order the writes arrive in, and repeating a write changes nothing.
   - **Conditional `DONE`:** a duplicate run commits nothing and emits no duplicate event.
   - **Event in the same transaction:** the result and the event are saved together or not at all, so an event can't be lost between them.

3. **Separate user failures from infrastructure failures.**
   - The contestant's code fails (wrong answer, time limit, runtime error, memory limit): that's a **verdict**. Commit it like any other result.
   - The infrastructure fails (Docker daemon, database, disk): call `release_submission` (sets the row back to `PENDING` if this worker still holds the lease), then **throw**, so BullMQ retries with backoff.
   - When BullMQ's last attempt fails, the worker's `failed` handler marks the row `FAILED` with verdict `SYSTEM_ERROR` (`where status <> 'DONE'`). The job stays in BullMQ's failed set as the DLQ, and an alert fires.
   - **`SYSTEM_ERROR` vs. `RUNTIME_ERROR`:** the status endpoint shows `SYSTEM_ERROR` to the contestant, so "the judge failed" is never confused with "your code crashed". If the contestant's code crashes *its own sandbox* (segfault, memory limit, container killed), that's an ordinary `RUNTIME_ERROR` verdict, committed once, with no retry loop. Only crashes of the *worker itself* (for example, output so large it exhausts the worker process) count toward the attempts cap.

4. **Deterministic judging across nodes.**
   - Scores are opcode counts (`sys.settrace`), so they don't depend on hardware.
   - Time limits use **CPU time** rather than wall-clock `SIGALRM`, so a busy node doesn't produce false time-limit verdicts from time-slicing or queueing.
   - **Measured from outside the contestant's process** (Phase 6, `src/worker/driver.py.ts`). The sandbox runs a trusted parent, `driver.py`, which runs **each test in a fresh child `python`** and measures it from outside:
     - **judges** each test by the kernel's CPU time for the child (`getrusage(RUSAGE_CHILDREN)` around its wait) against the exact limit (`TEST_CPU_LIMIT_MS`, default 1.5 s: what the old 3 s wall-clock limit gave at `--cpus=0.5` on an idle machine);
     - **stops** a test with a per-test `RLIMIT_CPU` set on the child before it runs any code (`SIGXCPU` at 1.2× the limit, rounded up to a second, then `SIGKILL` a second later), so noise near the limit doesn't decide the verdict and submitted code can't raise or disarm it;
     - **blocks fork** with `RLIMIT_NPROC = 0` on the child, so work can't move into a process the measurement doesn't see, and nothing survives a test. Root ignores `RLIMIT_NPROC`, so the sandbox runs as `--user=65534:65534`;
     - **stops idle code** with a per-test wall-clock deadline in the parent (`TEST_WALL_LIMIT_MS`, default 6 s = 2 × the CPU limit ÷ the 0.5 CPU share), set high enough that it never decides a CPU-bound verdict.

     Only the parent knows the tests. The worker sends them on stdin (`docker run -i`, no tests file), and each child gets only its own test's arguments; expected answers never enter the sandbox (the worker checks outputs). Each child is a new interpreter (exec'd, not a fork, so it inherits no memory). After each test the parent kills the child's process group and wipes `/tmp`, `/dev/shm` and SysV IPC, so no state carries over. The parent is non-dumpable (`PR_SET_DUMPABLE = 0`): a child, running as the same user, can't open its `/proc/<pid>/fd`, `mem` or `environ`. A per-run nonce from the worker marks the parent's one result line, so a child that reaches the container's stdout another way can't forge it; any extra stdout line fails the run.

     **The opcode count is still measured in the child**, because counting opcodes means tracing the interpreter that runs the code. The child is hardened, not tamper-proof: the tracer is installed before the contestant's code, keeps its state where an audit event guards it, and counts with an `itertools.count`. An audit hook (which can't be removed) refuses `sys.settrace`/`setprofile`, reaching frames (`sys._getframe`, `tb_frame`, `gi_frame`, `gc.get_objects`; `_getframe` fails with `ValueError`, which `namedtuple`, `enum` and `typing` already handle), replacing the tracer's or the hook's `__code__`/`__defaults__` (the hook itself is unreachable: no global name, and hooks can't be listed), `ctypes` and the CPython test modules, opening `/proc` and `/dev`, symlinks, `exec` and signals. Results carry a per-test token the child's code can't read, and a passing test that counted 0 opcodes is rejected. *Why this split, and what is still forgeable:* see "Out-of-process measurement" below.

     The container's `timeout` stays as the whole-run backstop.

     **Identical nodes, not any hardware.** CPU time removes the effect of load but not of core speed: the same test took 1.12 s of CPU on a performance core and 1.74 s on an efficiency core of the hybrid laptop CPU, and 2.40 s with another sandbox on the same physical core's second hardware thread. Like Codeforces or DMOJ, the design assumes identical worker nodes, and verdicts within a margin of the limit can differ between unlike machines. Opcode budgets (deterministic, but blind to C builtins) and hardware instruction counters (`perf_event_open`, blocked by Docker's default seccomp profile without extra capabilities, invariant #7) were considered and rejected. For reproducible local benchmarks, `SANDBOX_CPUSET` pins sandboxes to chosen CPUs (one per physical performance core); it is a local benchmark setting only.

     **One sandbox per physical core, enforced at start-up** (`src/worker/capacity.ts`). Identical nodes aren't enough if a node runs more sandboxes than it has physical cores: sandboxes then share a core's hardware threads, and at 40 sandboxes on the 8-core laptop 7–10 of 500 submissions crossed the time limit (Phase 3). Each worker reads the physical cores from `/proc/cpuinfo` (distinct physical/core id pairs, not hardware threads; `NODE_PHYSICAL_CORES` overrides), asks the Docker daemon for the worker containers of its compose service on the machine, and ranks itself among them by container number. It starts only if `rank × WORKER_CONCURRENCY ≤ physical cores`. Ranking keeps the outcome stable: the lowest-numbered workers always fit, also after a restart, and only the workers beyond capacity refuse (scaling to 3 × 4 on 8 cores leaves 2 running). `WORKER_CONCURRENCY` defaults to 4. `ALLOW_CPU_OVERSUBSCRIPTION=1` starts anyway with a warning, for benchmarks that deliberately compare with earlier phases' 10 per worker.
   - The judge image is **pinned by digest**, because opcode counts can change between Python patch versions. The worker logs the image ID at start-up and, when `JUDGE_IMAGE_ID` is set, refuses to start with any other image.

   **Out-of-process measurement: why, and what it prevents.** Before Phase 6 the driver ran the contestant's code in its own process, next to the opcode counter and the CPU timer. Submitted code could call `sys.settrace(None)` (0 opcodes, a perfect score for any correct answer), patch the timing functions or catch the timer (a slow solution passing the time limit), print a fake result, read the tests file (other tests' inputs), or leave a cache in `/tmp` for later tests. A parity-checked rewrite moved measurement out of the contestant's process: on the 751 distinct stored programs (`scripts/judge-corpus.ts`, `docs/benchmarks.md`), every verdict and score is unchanged. Opcode counts differ only where the old driver charged a one-time cost (a lazy `heapq` import, the ABC cache) to test 1; the child now preloads those, so each test is counted the same way. The price is one Python start per test (+33% sandbox time).

   | Attack | Before | Now | Adversarial test (`tests/integration/sandbox.test.ts`) |
   |---|---|---|---|
   | Fake or dodge the time limit (patch timers, catch `SIGPROF`, ignore `SIGXCPU`) | Possible until the whole-run rlimit | **Closed**: the parent reads the kernel's CPU time; the per-test rlimit is set before the code runs | fake its CPU time; ignoring SIGXCPU |
   | Print a fake result | Possible | **Closed**: children have no stdout; the result needs the run's nonce | print a fake result |
   | Forge the child's result on its pipe | n/a | **Closed**: needs a per-test token the code can't read | forge its own result |
   | Kill or signal the parent; write to its stdout through `/proc` | n/a | **Closed**: `os.kill` and `/proc` refused, parent non-dumpable; a dead parent never gives `ACCEPTED` (no result line → `RUNTIME_ERROR` or `InfraError`) | write to the container stdout, or signal the parent |
   | Read other tests' inputs or expected outputs | Tests file readable | **Closed**: tests on the parent's stdin only, answers never in the sandbox | see other tests |
   | Cache between tests (`/tmp`, `/dev/shm`, globals) | Possible | **Closed**: new process per test, files wiped (even locked directories) | carry state to the next test |
   | Turn off the opcode counter | `sys.settrace(None)` | **Harder, not impossible**: settrace, frames, ctypes, `/proc/self/mem` refused by the audit hook | turn off the counter; reach the bootstrap frame; reach its own memory |

   **What is still forgeable, and why.** The opcode count is produced inside the process that runs the code, and a CPython process can in principle rewrite its own memory: the audit hook closes the known routes, but Python's documentation says audit hooks are not a sandbox, and an unknown route (an interpreter bug, a C extension) would still let a correct solution claim a lower count. The gain is bounded by the per-test cap (1 point, an ideal solution's score), and every attempt so far is blocked by a test. Making the count tamper-proof would need a counter outside the process: hardware instruction counters (`perf_event_open`, blocked by Docker's seccomp profile, invariant #7), or ptrace single-stepping (far too slow and also needs extra capabilities).

   *Interview line:* "I closed the timing exploit completely, by measuring CPU time and enforcing limits from a separate process with the kernel's numbers. The opcode score can't be fully moved out of process, because counting bytecode means tracing the interpreter that runs it, so I made it hard to forge, tested every attack I found, and capped what a successful forgery could win."

5. **Graceful shutdown.** On `SIGTERM`, the worker calls `await worker.close()` so containers already running finish before the node scales down.

**Autoscaling:** The number of workers scales with queue depth: KEDA's Prometheus scaler on Kubernetes (Phase 6, `k8s/keda.yaml`: 0–4 workers, threshold 4 jobs per worker, fallback 4), reading the reconciler's `queue_jobs` gauge for waiting + prioritized + active + delayed jobs. With Docker Compose, workers are scaled by hand (`--scale worker=N`). Counting active jobs keeps it from scaling to zero mid-job; reading BullMQ's counts instead of its Redis keys keeps it independent of BullMQ's key layout. The pod grace period exceeds the worker's own forced exit (container timeout + 15 s), so a scale-down drains jobs instead of killing them.

---

### 3.7 Kafka (`submission.judged` event stream)
**What:** One event per judged submission, published by Debezium from the outbox table (§3.8):

```json
{ "submissionId": "…", "userId": "…", "problemId": "…",
  "verdict": "ACCEPTED", "score": 14.3, "instructions": 81234, "judgedAt": "…" }
```

The topic is **partitioned by `user_id`**.

**Why Kafka here:** This is a fan-out event-streaming workload, which is what Kafka is built for:
- **Multiple independent consumer groups** (leaderboard, analytics, audit) read the same events at their own pace without affecting each other.
- **Replay:** the leaderboard can be rebuilt from scratch by resetting the consumer offset.
- **Decoupling:** adding a new consumer (notifications, plagiarism checks) needs no change to the workers.

**Delivery:** at-least-once. The same event can arrive twice (for example, Kafka Connect restarts and re-sends events published since its last saved position). Every consumer must therefore be idempotent, and the leaderboard also doesn't depend on event order (§3.10).

**Producer settings** (Kafka Connect's producer): `acks=all` and `enable.idempotence=true`, so a published event is on all in-sync replicas and producer retries don't create duplicates inside Kafka.

---

### 3.8 Debezium outbox connector (Kafka Connect)
**What:** Debezium's Postgres connector, running inside Kafka Connect, reads Postgres's write-ahead log (WAL) through logical replication. It's limited to the `event_outbox` table, and its **Outbox Event Router** turns each inserted row into a Kafka message on `submission.judged`, keyed by `user_id`. The deployed config is `infra/kafka-connect/judge-outbox.json` (Debezium 3.7, Kafka 4.3). Connect runs from `infra/kafka-connect/Dockerfile`: the `apache/kafka` image the broker already uses, plus the checksum-pinned Debezium Postgres plugin (which includes the Outbox Event Router), instead of the ~820 MB all-connectors Debezium image. The parts of the config that matter:

```json
{
  "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
  "plugin.name": "pgoutput",
  "database.hostname": "postgres",
  "database.user": "debezium",
  "database.password": "${env:DEBEZIUM_DB_PASSWORD}",
  "database.dbname": "judge",
  "topic.prefix": "judge",
  "table.include.list": "public.event_outbox",
  "publication.name": "judge_outbox_pub",
  "publication.autocreate.mode": "disabled",
  "slot.name": "judge_outbox_slot",
  "snapshot.mode": "initial",
  "tombstones.on.delete": "false",
  "heartbeat.interval.ms": "10000",
  "topic.creation.default.replication.factor": "1",
  "topic.creation.default.partitions": "1",
  "key.converter": "org.apache.kafka.connect.storage.StringConverter",
  "value.converter": "org.apache.kafka.connect.json.JsonConverter",
  "value.converter.schemas.enable": "false",
  "transforms": "outbox",
  "transforms.outbox.type": "io.debezium.transforms.outbox.EventRouter",
  "transforms.outbox.table.field.event.key": "aggregateid",
  "transforms.outbox.table.expand.json.payload": "true",
  "transforms.outbox.route.topic.replacement": "submission.judged"
}
```

- **Least privilege.** The connector logs in as `debezium` (`migrations/0006_debezium.sql`): `REPLICATION` plus `SELECT` on `event_outbox`, nothing else. The migration creates the publication itself (`FOR TABLE event_outbox WITH (publish = 'insert')`) and the connector doesn't (`autocreate.mode=disabled`), because creating a table publication needs ownership of the table. `publish = 'insert'` also keeps the cleanup's deletes out of the replication stream.
- **The password** comes from Kafka Connect's environment through Kafka's `EnvVarConfigProvider` (`${env:…}`), not from the file. It's a local-only credential, like `postgres:postgres`.
- **Message format.** The key is the bare `user_id` string (partitioning). The value is the outbox `payload` as plain JSON (`expand.json.payload`, no Connect schema envelope), so consumers read the §3.7 event directly.
- **Topics.** Broker auto-creation is off. `submission.judged` is created by a compose init step (6 partitions, `message.timestamp.type=LogAppendTime`, 7-day retention). Connect creates its own internal topics and Debezium's heartbeat topic (`topic.creation.*`).
- **`snapshot.mode=initial`:** on the very first start the connector publishes the outbox rows already in the table, then streams. Consumers are idempotent, so a re-sent row is harmless.
- **Offsets:** Kafka Connect saves the connector's WAL position every 10 s (`OFFSET_FLUSH_INTERVAL_MS`, default 60 s), which bounds how many events are re-sent after a crash.

**Why Debezium here:**
- **No dual write, no polling.** The event row commits in the same transaction as the result, and Debezium picks it up from the WAL within milliseconds. The worker never has to retry a publish.
- **Commit order is kept.** The WAL is in commit order, so events reach Kafka in the order their transactions committed. A polling relay with several instances can reorder them.
- **No custom relay code.** It's the standard implementation of the transactional outbox pattern, so there's less code of your own to get wrong.
- **It's off the judging path.** If Debezium, Kafka Connect or Kafka is down, submissions are still judged and stored; only the leaderboard lags.

**Delivery:** Kafka Connect saves the connector's position in the WAL (its LSN) in Kafka. After a crash it resumes from the last saved position, so events published since then can be sent again: at-least-once. Consumers are idempotent (§3.10).

**Requirements and risks:**
- Logical replication: the Postgres container starts with `-c wal_level=logical`, and a `debezium` role has the `REPLICATION` attribute. Running Postgres ourselves (§7) makes this a config flag rather than a hosting-plan question.
- **Replication-slot growth.** While Debezium is stopped, Postgres keeps all WAL since the slot's position, which uses disk. Monitor slot lag (`pg_replication_slots`), alert on it, and cap it with `-c max_slot_wal_keep_size=2GB`. If the cap is hit, the slot is invalidated. Recovery: recreate the connector and rebuild the leaderboard from the `submissions` table.

**Fallback (polling relay):** If logical replication isn't available (for example, if this is ever moved to a managed Postgres that doesn't allow external replication slots), add a `sent_at` column to `event_outbox` and run a small relay instead. It loops `select … where sent_at is null order by created_at limit 100 for update skip locked`, publishes the batch, and sets `sent_at`. The guarantees are the same (at-least-once, nothing lost), but it polls and can reorder events.

**Cleanup:** The reconciler service deletes outbox rows older than 7 days (`OUTBOX_RETENTION_DAYS`) at start-up and then daily, in batches of 5,000. Debezium has already read them from the WAL, and the publication publishes inserts only, so the deletes never reach Kafka (`tombstones.on.delete=false` is a second guard). `verify`'s one-event-per-DONE-row check only covers rows judged inside the retention window.

---

### 3.9 Reconciler
**What:** A periodic job (every ~30 s, `RECONCILER_INTERVAL_SECONDS`) that finds work that fell through the cracks: `PENDING` rows unchanged for 2 minutes (`RECONCILER_PENDING_AGE_SECONDS`) and `RUNNING` rows whose lease expired more than 30 s ago (`RECONCILER_GRACE_SECONDS`). "Stale" is defined once, in the SQL function `submission_is_stale`, and used both to find rows (`find_stale_submissions`) and to give up on them (`fail_stale_submission`):

```sql
(status = 'PENDING' and updated_at  < now() - make_interval(secs => p_pending_age_seconds))
or (status = 'RUNNING' and lease_until < now() - make_interval(secs => p_grace_seconds))
```

For each row:

| Condition | Action |
|---|---|
| `attempts >= 5` (`RECONCILER_MAX_ATTEMPTS`) | `fail_stale_submission`: mark `FAILED` with verdict `SYSTEM_ERROR` (`error = 'gave up after 5 attempts'`) **only if the row is still stale**, so a worker that claimed it after the scan keeps it. Remove a still-queued job so no worker claims the `FAILED` row again. Alert. This stops a submission that crashes workers ("poison pill") from looping forever. |
| BullMQ job exists and is `waiting`, `delayed` or `active` | Do nothing. It's already queued (e.g. a large backlog) or running. |
| BullMQ job exists but is `completed` or `failed` | `job.remove()`, then add again with the same `jobId`. Otherwise the old job's id silently blocks the re-add. |
| No BullMQ job | Add it with `jobId = submission id`. |

**Why:** This closes every gap where work could disappear:
- the API wrote to Postgres but the enqueue failed
- Redis lost jobs during a failover
- a worker died and stall detection didn't rescue the job
- a job ran out of BullMQ retries without its row being marked `FAILED`

**Why it doesn't cause duplicate runs:** A slow job is not "stuck". Its lease (90 s) is longer than any judge run, the reconciler waits a further 30 s grace period, and it skips any job that's still active in BullMQ. Duplicates can still happen in rare cases (§4.3), but the claim and the conditional commit make them harmless.

**Running a single instance:** Each pass takes a Postgres advisory lock (`pg_try_advisory_lock`) on a dedicated connection and releases it at the end, so only one pass runs at a time even when the reconciler is deployed on every node, and any copy can run the next pass. If the lock connection dies mid-pass, a second pass may overlap with it; that is harmless, because `jobId` dedup and the conditional SQL functions make every action idempotent.

---

### 3.10 Leaderboard service
**What:** A Kafka consumer (group `leaderboard`, `src/leaderboard/consumer.ts`) that maintains `leaderboard:{problemId}` as Redis sorted sets and serves a live page (`/leaderboard` through Nginx) that gets rank changes over WebSocket. Per batch of events it writes Redis, then marks the offsets processed, so a crash replays the batch (at-least-once).

**Ranking with one number:** The ranking is "higher score wins; on equal score, fewer instructions wins". `ZADD … GT` compares a single number, so both values are packed into one (`src/leaderboard/rank.ts`):

```
rank_value = round(score × 100) × 10^10 − instructions
ZADD leaderboard:{problemId} GT rank_value {userId}
```

A higher score always gives a higher value, and on equal score fewer instructions gives a higher value. The value stays exact in a double while `instructions < 10^10` and `round(score × 100) ≤ 900,719`; the packing refuses anything outside that range instead of rounding into a wrong order. Because `GT` only ever raises a value, applying an event twice or out of order gives the same result.

**Zero scores never rank.** `commit_result` emits an event for every verdict but never stores a zero score in `submissions`; the consumer skips those events too, so the board is exactly what `submissions` implies.

**Where the sets live:** in the queue's Sentinel Redis, under `leaderboard:*` (like the rate-limit buckets under `rl:*`). They're derived data, so a separate Redis would add a container without adding safety.

**Live updates across replicas.** Each consumer replica owns only some partitions, so a WebSocket server can't rely on its own consumer to hear about every change. After each batch the consumer `PUBLISH`es the changed problems on `leaderboard-updates`. Every WebSocket server subscribes and sends its browsers a fresh top-N snapshot of those problems, at most every 250 ms each. Snapshots instead of diffs: a browser that missed a push is correct again at the next one.

**Rebuild** (`npm run leaderboard:rebuild`, `--check` to compare only). It is used after Redis data loss or a lost replication slot, and by `verify`. It's safe while the consumer runs:
1. Read `submissions` (snapshot A), write each problem into a temporary key and `RENAME` it over the live one (atomic: browsers never see an empty board). Sets for problems no longer in the table are deleted.
2. Read `submissions` again (snapshot B) and `ZADD … GT` it into the live keys.

Step 1 alone could lose an event the consumer applied to the old key between snapshot A and the `RENAME`. An event reaches the consumer only after its transaction committed in Postgres, so anything applied before the `RENAME` is in snapshot B. Everything after lands on the new key. (`tests/integration/leaderboard.test.ts` injects exactly that write and fails without step 2.)

**Why:** Reading a leaderboard from a sorted set is O(log N), versus scanning Postgres on every page load. The sorted set is a **derived view, not a source of truth**: it can be rebuilt from the `submissions` table or by replaying the Kafka topic.

**Analytics consumer** (`src/analytics/consumer.ts`, group `analytics`): counts verdicts per problem, to show independent consumer groups. A plain `HINCRBY` would count a re-sent event twice, so a Lua script counts a submission only if `SADD analytics:seen <id>` added it, and counts repeats in `analytics:duplicates`. That counter is the measured number of duplicate events absorbed.

---

### 3.11 Observability
| Tool | Used for |
|---|---|
| **Prometheus** (`prom-client`, `/metrics` on every service) | Queue depth, queue-wait time, execution time, verdict counts, retries, DLQ size, rate-limit rejections, containers per node, **Debezium lag** (`MilliSecondsBehindSource`), **replication-slot WAL size**, **oldest PENDING age**, reconciler re-queues, lease takeovers, duplicate commits (`commit_result` returned false) |
| **Grafana** | Dashboards and alerts: queue growing, DLQ above 0, Debezium lag above 30 s, slot WAL above a size limit, oldest PENDING above 5 min, p95 above target |
| **OpenTelemetry → Jaeger** | One trace per submission across API → Redis → worker → Postgres → Debezium → Kafka → leaderboard, with trace context carried in job data, the outbox row and Kafka headers |
| **pino** (structured JSON logs) | Every log line includes `service` and `nodeId`; job lines add `submissionId`, `workerId`, `attempt`; lines inside a span add `traceId` / `spanId` |

**How the trace context travels (as built, Phase 5).** The API stores the submit request's W3C `traceparent` on the `submission_log` row (migration `0008`) and in the BullMQ job data. The worker continues the trace from the job, or from the row when the job carries none (one re-added by the reconciler, or lost in a Redis failover). `commit_result` copies the row's `traceparent` into `event_outbox`, still inside its one transaction and with its signature unchanged, and Debezium's outbox router puts it in the Kafka header `traceparent` (`table.fields.additional.placement`). Debezium itself emits no spans: Debezium's tracing would need OpenTelemetry inside Kafka Connect. Instead the leaderboard consumer adds an `outbox → kafka (debezium)` span from two real timestamps, the commit's `now()` (`judgedAt`) and the broker's append time (`LogAppendTime`), marked `span.reconstructed = true`. So the commit-to-Kafka lag shows where it happens. Automatic spans cover HTTP, Express, `pg` and ioredis, but only inside a submission's trace (`requireParentSpan`), so BullMQ's polling and the reconciler's queries don't flood Jaeger.

**Metrics in Prometheus.** Every app service serves `/metrics` (`prom-client`). Prometheus finds replicas through Docker service discovery and labels each series with its container (`replica`). Worker pods on the Phase 6 k3d cluster aren't reachable from the Compose network, so Prometheus discovers them through the Kubernetes API and scrapes them through the API server's pod proxy (`k8s/prometheus.yaml`, read-only RBAC), with the same `job` and `replica` labels plus the pod's `version`. Kafka Connect exposes Debezium's `MilliSecondsBehindSource` through the JMX exporter agent, and `postgres_exporter` exposes the replication slot's position. Postgres and BullMQ state that no single worker sees (oldest `PENDING` age, queue depth, DLQ size) comes from the reconciler at scrape time. `claim_submission` returns `TAKEN_OVER` for a takeover (migration `0007`), so `lease_takeovers_total` counts real takeovers, not guesses.

---

## 4. Failure Cases and How the Design Handles Them

Each table follows a submission through one stage. "Result" is what the contestant and the system end up with.

### 4.1 Submit (API)

| Failure | What happens | How the design handles it | Result |
|---|---|---|---|
| Client times out and retries a submit the server already accepted | Second identical request | `unique (user_id, idempotency_key)`: the insert is a no-op and returns the original `submissionId` | One submission, not two |
| API crashes before saving to Postgres | Client gets an error | Client retries with the same idempotency key | Accepted on retry |
| API crashes after saving (②) but before enqueueing (③) | Row is `PENDING`, no job exists | Reconciler finds the stale `PENDING` row and enqueues it | Judged, a couple of minutes late |
| Redis (queue) down at submit, briefly (< 10 s) | Enqueue fails or hangs | The API's queue connection fails a command after one retry, and the API waits at most `ENQUEUE_TIMEOUT_MS` (2 s) for the enqueue. The row is already saved, so it still returns `202`; the reconciler enqueues once Redis is back | Judged after Redis recovers |
| Postgres down at submit | Can't save the row | API returns `503`; client retries with the same idempotency key | Nothing accepted that could be lost |
| Rate-limiter Redis down (same Sentinel Redis as the queue) | Can't read buckets or the queue depth | Per-user and per-IP limits fail open after at most 100 ms. The global limit uses the last known depth for 10 s (covers a failover), then fails closed with `503` | Short outage: still `202`. Long outage: `503` + `Retry-After`; nothing accepted that could be lost |
| Queue backlog above `QUEUE_MAX_WAITING` | Workers can't keep up | Global layer answers `503` + `Retry-After` | Backlog stays bounded; clients retry with the same idempotency key |
| One user spams | Their token bucket is empty | `429` + `Retry-After` | Other contestants unaffected |
| Huge payload | Oversized body | `express.json` limit + code-length check → `413`/`400` | Rejected before touching storage |

### 4.2 Queue (Redis + BullMQ)

| Failure | What happens | How the design handles it | Result |
|---|---|---|---|
| Redis primary crashes | Sentinel promotes a replica in seconds | ioredis reconnects through Sentinel; jobs lost to async replication are re-enqueued by the reconciler. A worker idle in `BZPOPMIN` at the moment of the failover can keep a dead blocking connection (BullMQ's watchdog disconnects it mid-Sentinel-lookup and ioredis never retries); its **fetch watchdog** sees jobs waiting while it takes none for `FETCH_STALL_SECONDS` (30 s) and restarts the worker (`src/worker/fetchWatchdog.ts`, found in the Phase 5 rehearsal). Rarer: `+switch-master` closes an ioredis client's connector during its Sentinel lookup and the client ends for good (`Connection is closed`); any service whose Redis client ends without our code closing it **exits and is restarted** (`createRedis` in `src/shared/redis.ts`) | Brief pause, nothing lost |
| Redis restarts | Jobs reloaded from the AOF (up to ~1 s lost) | Reconciler re-enqueues anything lost | Nothing lost |
| Redis memory full | `noeviction` rejects new writes; nothing is silently dropped | Enqueue fails like "Redis down" (row saved, reconciler retries); backpressure rejects new submits before this point | Delay, not loss |
| Backlog spike (thousands queued) | Queue-wait time grows | Global backpressure returns `429`/`503` above a threshold; autoscaler adds workers; the reconciler skips jobs that are already waiting, so it doesn't add duplicates | Bounded latency, explicit rejections |
| Re-queue blocked by an old job with the same id | BullMQ ignores `add` because a `completed`/`failed` job still holds the `jobId` | Reconciler removes the old job first, then re-adds | Job actually re-runs |

### 4.3 Judge (workers)

| Failure | What happens | How the design handles it | Result |
|---|---|---|---|
| Worker crashes mid-judge | Job lock expires; row is `RUNNING` with a lease | BullMQ stall detection re-queues the job. The next worker sees `LeaseHeld` and delays the job until the 90 s lease expires (using no retry attempt), then claims it | Judged once more; no duplicate result |
| Job is just slow (not stuck) | Still running inside the time limit | Lease (90 s) exceeds the max judge time; reconciler waits for lease expiry + 30 s and skips active jobs | No re-queue, no duplicate run |
| Two workers end up judging the same submission (false stall detection, or a "zombie" worker cut off from Redis keeps running) | Both reach `commit_result` | Conditional `UPDATE … WHERE status <> 'DONE'`: the first commit wins; the second changes nothing and emits no event | One result, one event |
| Worker crashes after committing but before acking the BullMQ job | Job re-runs | `claim_submission` returns `DONE`, so the worker completes the job without judging | No re-judge, no duplicate event |
| Worker crashes between saving the result and publishing the event | — | Can't happen: the event is written to `event_outbox` in the same transaction as the result | Event never lost |
| Docker daemon / DB / disk error | Infrastructure failure, not the contestant's fault | Release the lease, throw, BullMQ retries with exponential backoff | Judged on a later attempt |
| Retries exhausted | BullMQ moves the job to the failed set (DLQ) | `failed` handler marks the row `FAILED`; alert fires; DLQ can be replayed after the fix | Visible failure, never silent |
| Marking `FAILED` itself fails (DB down) | Row stays `RUNNING` | Lease expires; reconciler re-queues; `attempts` cap eventually marks it `FAILED` | Bounded, never stuck forever |
| Poison submission that crashes the worker every time | Repeated stalls | BullMQ `maxStalledCount` fails the job and the `failed` handler writes `FAILED` / `SYSTEM_ERROR` to Postgres; if that write is lost, the reconciler's `attempts >= 5` cap marks it instead | Terminal state, shown to the contestant as `SYSTEM_ERROR`; doesn't loop forever or starve others |
| Contestant code crashes its own sandbox (segfault, OOM-killed container) | Container exits abnormally | Treated as a `RUNTIME_ERROR` verdict and committed, not retried | One verdict, no retry loop |
| Contestant code: infinite loop, fork bomb, memory blow-up, network access | Hostile or buggy code | Sandbox limits: CPU-time limit, 30 s container timeout, `--memory`, `--pids-limit`, `--network=none`, read-only FS | Normal verdict (TLE / runtime error), worker unaffected |
| Node overloaded | Code runs slower in wall-clock time | Time limits use CPU time; scores use opcode counts | Same verdict and score as on an idle node of the same type (verdicts near the limit can differ on unlike hardware, §3.6 rule 4) |
| Worker node scaled down mid-job | `SIGTERM` | Graceful shutdown finishes running containers; anything left is covered by the lease + stall detection | No lost work |
| Version skew: the API accepted a problem or language this worker doesn't know | Different versions run at once (below) | The worker throws `VersionSkew`, an `InfraError`: release the lease, BullMQ retries with backoff (5, 10, 20, 40 s), by when an up-to-date worker usually takes it (`src/worker/precheck.ts`) | Judged late, never a wrong verdict. With no up-to-date worker within the retries: `FAILED` / `SYSTEM_ERROR`, replayable from the DLQ once fixed |

**Version skew.** The API and the workers are separate programs that don't update at the same moment, so for a while the API can know a problem (or language) that some worker doesn't. Common ways it happens:

- **Deploy order:** the API is shipped before the workers.
- **Rolling update:** old and new workers run side by side for a short time, and any of them can take a job.
- **Forgotten worker:** one on another machine (`DEMO.md` Part F) never got updated.
- **Rollback:** the workers are reverted to an older version because of some other bug, while the API still offers the new problem.
- **Stale image:** a worker restarts from an old cached build.

Updating the workers before the API prevents the first two for new problems (deploy the workers with `scripts/k8s-up.sh`, and update the API only once their rollout has finished), but it relies on everyone getting the order right. Before Phase 6 the worker committed `RUNTIME_ERROR: Unknown problemId`, a permanent verdict on code that may be correct. Now a mistake costs a delay, not a wrong verdict: during a deploy different versions run at once, so a worker doesn't blame the contestant for something it doesn't know about.

### 4.4 Events (Debezium, Kafka, leaderboard)

| Failure | What happens | How the design handles it | Result |
|---|---|---|---|
| Kafka down | Debezium can't publish | Connector retries; Postgres keeps the WAL in the replication slot; Debezium resumes from its saved position when Kafka is back. The Connect worker loses its group coordinator and rejoins as a new member; `scheduled.rebalance.max.delay.ms=0` (single worker) reassigns the connector at once instead of after Connect's 5-minute default | Leaderboard is late, nothing lost (measured: 126 judged during a 2-min outage, all consumed 11.8 s after Kafka returned) |
| Debezium / Kafka Connect crashes | Stops reading the WAL | Restarts from its last saved position (LSN, saved every 10 s); events since then are published again; consumers are idempotent (`ZADD … GT`; analytics dedupes by submission id) | Duplicate events, same leaderboard (measured: SIGKILL, 9 duplicates absorbed, 0 lost) |
| Debezium down for a long time | The replication slot holds WAL, so Postgres disk use grows | Alert on slot WAL size; `max_slot_wal_keep_size` caps it. If the cap is hit: recreate the connector and rebuild the leaderboard from `submissions` | Disk use bounded; leaderboard fully recoverable |
| Postgres container restarts | Brief outage for every service | Data and the replication slot are on a named volume and survive the restart; services reconnect; Debezium resumes from its saved position | Brief pause, nothing lost |
| Postgres volume lost | Source of truth gone | Restore from the nightly `pg_dump`; Redis, Kafka and the leaderboard are derived and get rebuilt from it | Data since the last dump is lost (known limit, §4.7) |
| Debezium down while judging continues | — | Judging doesn't depend on Debezium; results and events keep committing to Postgres | Contest unaffected, leaderboard catches up |
| Events arrive out of order | Older result processed after a newer one | `GT` only raises the value, so order doesn't matter | Correct leaderboard |
| Same score, fewer instructions | Plain `ZADD GT score` wouldn't update | Packed `rank_value` (§3.10) puts the instruction tie-break into the one number | Efficient solution ranks higher |
| Leaderboard service crashes | Stops consuming | Restarts from the last committed offset and reprocesses a few events idempotently | Brief lag, correct state |
| Leaderboard Redis data lost | Sorted set gone | Rebuild from the `submissions` table (source of truth) or by replaying the Kafka topic | Fully recoverable |
| Analytics consumer is slow | Its consumer group falls behind | Separate consumer group, so the leaderboard is unaffected | Isolation between consumers |

### 4.5 Background jobs and the database

| Failure | What happens | How the design handles it | Result |
|---|---|---|---|
| Reconciler down | Recovery paused | Normal path is unaffected; alert on "oldest PENDING age"; it catches up on restart | Recovery delayed, nothing lost |
| Two reconcilers running | Could double re-queue | Postgres advisory lock: only one runs; `jobId` dedup as a second guard | One re-queue |
| Postgres down | Source of truth unavailable | API returns `503`; workers fail to claim/commit and retry with backoff; Debezium pauses | System pauses safely; resumes with nothing lost |
| Clock skew between machines | Lease times could disagree | All lease checks use Postgres `now()`, a single clock | No effect |

### 4.6 Guarantees

| Property | Guarantee | How |
|---|---|---|
| Submission durability | An accepted (`202`) submission is never lost | Saved to Postgres before acknowledging; reconciler |
| Processing | At-least-once | BullMQ retries + stall detection + reconciler |
| Results | Effectively exactly-once | Lease claim + conditional commit + idempotent max-merge |
| Events | At-least-once delivery, never lost | Transactional outbox + Debezium CDC |
| Leaderboard | Eventually consistent, order-independent | Idempotent `ZADD GT` with packed rank value |
| Termination | Every submission ends `DONE` or `FAILED` | BullMQ attempts + reconciler `attempts` cap |

### 4.7 Known limits

- **Postgres is the one component the design can't work around.** If it's down, the system pauses (safely) instead of degrading. Locally it's a single container with a named volume and a nightly `pg_dump`. The production step would be a streaming replica with automatic failover (e.g. Patroni), or a managed Postgres that allows replication slots.
- **The leaderboard lags behind the database** by Debezium + Kafka + consumer latency, normally under a second (measured p95 847 ms commit-to-leaderboard, almost all of it Debezium). The status endpoint reads Postgres and is always current.
- **While the rate-limiter's Redis is down**, per-user and per-IP limits aren't enforced (fail-open). The global limit still protects the workers: it trusts the last known queue depth for 10 s, then rejects new submits with `503`. Since the buckets share the queue's Sentinel Redis, a long Redis outage means `503`s rather than `202`s accepted for the reconciler.
- **Backpressure overshoots by up to a second of traffic.** Each API replica caches the waiting count for 1 s, so the backlog can pass `QUEUE_MAX_WAITING` briefly (112–115 for a threshold of 100 at 20 submits/s).
- **Clients wedged by a Redis failover are restarted, not repaired.** Two ioredis/BullMQ reconnect races (§4) are handled by restarting the process. The fetch watchdog can only see the symptom (free slots, waiting jobs, no fetches), so an idle wedged worker stays wedged until jobs wait for 30 s; a client that ended exits at once, dropping that process's in-flight requests. Fixing the reconnect inside BullMQ/ioredis would be the real fix.
- **A Sentinel failover can lose the last ~1 s of queue writes.** The reconciler recovers those jobs, but they're judged a few minutes late.
- **Time-limit verdicts assume identical worker nodes.** CPU time still depends on core speed (1.12 s vs 1.74 s on the laptop's performance vs efficiency cores) and on hyper-threading contention. Submissions near the limit can get different verdicts on unlike machines, including the second demo machine (`DEMO.md` Part F). The same happens on one machine that runs more sandbox CPU than it has physical cores: with 4 workers × 10 sandboxes × 0.5 CPU on the 12-thread laptop, 10 of 500 submissions crossed the 1.5 s limit that they passed at 1–2 workers (`docs/benchmarks.md`, Phase 3). Workers now refuse to start beyond one sandbox per physical core (§3.6 rule 4), so this needs `ALLOW_CPU_OVERSUBSCRIPTION=1`. Mixed core types (the laptop's performance and efficiency cores) remain: the check counts cores, not their speed. Scores (opcode counts) are unaffected.
- **The opcode count is harder to forge, not tamper-proof.** Since Phase 6, CPU time, time limits, results and test data are handled by a separate parent process (§3.6 rule 4). The opcode counter still runs in the contestant's process, because it traces the interpreter that runs the code. An audit hook blocks the known routes to it, but a route it doesn't know (an interpreter bug) would let a correct solution claim a lower count, capped at 1 point per test.
- **Problems are code, not data.** Each problem is a TypeScript module (test cases plus output checking) built into both the API and the worker, so adding or changing one is a deploy: workers first, then the API (version skew, §4.3). Storing problems in the database would need the checkers to be data too (e.g. expected outputs or a checker image), a redesign outside the current scope.
- **Debezium depends on a Postgres replication slot.** A long Debezium outage grows the slot's WAL on the Postgres volume, so it needs monitoring and a size cap. If the slot is lost, the leaderboard has to be rebuilt from `submissions`.

---

## 5. Data Ownership

| Data | Source of truth | Derived copies |
|---|---|---|
| Submissions, verdicts, status | Postgres `submission_log` | BullMQ job data (temporary) |
| Best score per user/problem | Postgres `submissions` | Redis leaderboard sorted set |
| Judged events | Postgres `event_outbox` (kept 7 days) | Kafka topic (retention period), analytics store |
| Rate-limit state | Redis (temporary, OK to lose) | — |

---

## 6. Key Design Decisions (summary)

| Decision | Chosen | Rejected | Reason |
|---|---|---|---|
| Job queue | BullMQ on Redis | Kafka, RabbitMQ | Kafka has per-partition head-of-line blocking and no per-job retry/DLQ; RabbitMQ adds little over BullMQ |
| Queue durability | Postgres `submission_log` + reconciler | Trusting Redis alone | Redis replication is asynchronous and AOF can lose about 1 s |
| Postgres as the queue (`SKIP LOCKED`) | Not used | — | Viable at this scale, but polling and row locks create contention and table bloat at high volume; Redis is better suited to the dispatch path |
| Duplicate-run protection | Lease claim + conditional commit | Trusting single delivery | No queue can guarantee exactly-once delivery; duplicates have to be harmless |
| Score write | Atomic SQL max-merge | Read-then-write in Node | Read-then-write races across nodes |
| Event publishing | Transactional outbox + Debezium CDC | Publish from the worker after commit; polling relay | Publishing after commit is a dual write that loses events on a crash or Kafka outage. Debezium reads the WAL in commit order without polling. The polling relay stays as the fallback (§3.8). |
| Feeding the job queue | API enqueues directly + reconciler | Debezium → Kafka → BullMQ | Puts Kafka on the judging path for little gain; see §6.1 |
| Result fan-out | Kafka | Redis pub/sub | Pub/sub has no persistence or replay; Kafka supports independent consumer groups. (Pub/sub is used only downstream, to tell every leaderboard replica's WebSocket clients that a board changed: losing one notice is harmless, the next snapshot carries the state, §3.10) |
| Leaderboard ranking | Packed rank value + `ZADD GT` | `ZADD GT score` | Plain score can't express the instruction tie-break |
| Leaderboard consumer offsets | Commit after the Redis write (`eachBatch`, manual resolve) | Auto-commit on receipt | A crash between receipt and write would skip events; replaying is harmless because `ZADD GT` is idempotent |
| Zero-score results on the board | Never ranked (skipped by the consumer and the rebuild) | Rank them at the bottom | Matches `commit_result`, which never stores a zero score in `submissions`, so the board and the table agree and `verify` can compare them exactly |
| Leaderboard storage | Sorted sets in the existing Sentinel Redis | A separate Redis for the leaderboard | It's derived data, rebuildable from `submissions`; one more Redis adds a container and a failover story for nothing |
| Leaderboard rebuild | Two passes: build in a temp key + `RENAME`, then a `ZADD GT` top-up from a second read | Rebuild the live key in place; one snapshot + `RENAME` | In place shows a half-built board; a single snapshot can overwrite a result the consumer applied during the rebuild (covered by a test that fails without the top-up) |
| Analytics duplicates | Count once per submission id (Lua `SADD` gate), count repeats separately | Count every delivery | Kafka delivery is at-least-once (measured: 7–9 duplicates per Connect crash); the duplicate counter makes that visible instead of inflating stats |
| Outbox retention | Reconciler deletes rows older than 7 days; publication is insert-only; `verify`'s event check covers that window | Keep forever; delete from a cron container | Bounded table; deletes never reach Kafka; the reconciler already runs one-at-a-time under an advisory lock |
| Kafka Connect image | `apache/kafka` (the broker's image) + the checksum-pinned Debezium Postgres plugin | `quay.io/debezium/connect` | The all-connectors image is ~820 MB and wouldn't download (quay.io ~4 KB/s); the plugin is ~10 MB and has the Outbox Event Router |
| Connect rebalance delay | `scheduled.rebalance.max.delay.ms=0` (one worker) | Default 5 min | After Kafka returned, the lone worker rejoined as a new member and its connector stayed unassigned for 5 min (events 5 min late). With no other worker to wait for: caught up in seconds |
| Kafka client | kafkajs 2.2.4 | `@confluentinc/kafka-javascript` | Pure JS, no native build; verified against Kafka 4.3 (consumer groups, offsets, lag 0 after 5903 events) |
| Integration tests that commit results | Separate `judge_test` database | The stack's database | Since Phase 4, a commit in the stack's database reaches the live leaderboard via Debezium; tests that then delete their rows would leave entries with nothing behind them |
| Rate limiting | Redis Lua token bucket | Per-process limiter, fixed window | Per-process limits multiply by replica count; fixed windows allow 2× boundary bursts |
| Time limits | CPU time on identical nodes | Wall clock; opcode budget | Wall clock varies with node load; an opcode budget can't see time spent in C builtins |
| Environment | Fully local Docker Compose (same file on one VM for a live link) | Supabase + Upstash + Vercel | Chaos tests need to kill components; Debezium and Sentinel need infrastructure control; no per-command billing; serverless can't hold connections. See §7.1 |
| Postgres access | `pg` driver, direct connections | `supabase-js` (PostgREST over HTTP) | Session advisory locks and `LISTEN/NOTIFY` need a persistent connection; real transactions; lighter than the local Supabase stack. See §7.2 |

### 6.1 Why Debezium isn't used to feed the job queue

An appealing alternative: the API writes only to Postgres, and Debezium streams new `submission_log` rows to Kafka, which feeds them into the BullMQ queue. The API makes one call instead of two. It was rejected for these reasons:

1. **Kafka Connect can't create BullMQ jobs.** A BullMQ job isn't one Redis key. `queue.add` runs a Lua script that writes the job's data, the wait list, the id counter and the events stream together. Generic Kafka Connect Redis sinks only do plain writes like `SET` or `XADD`, so workers would never see the jobs. It would need a custom dispatcher service that reads Kafka and calls `queue.add`.
2. **It puts Kafka on the judging path.** In this design, a Kafka outage only delays the leaderboard. With CDC dispatch, Kafka, Debezium, Kafka Connect and the dispatcher all have to be up for anything to be judged. That's four more components that can stop the contest.
3. **It doesn't remove the reconciler.** It replaces only one of the reconciler's four cases ("enqueue failed after the save"). Redis losing jobs in a failover, and workers dying while holding a lease, still need it.
4. **The problem it solves is already solved.** The API's second write is safe because Postgres is written first and the reconciler catches a failed enqueue. That costs a few milliseconds per submission.
5. **More latency per submission.** Every submission would wait for Postgres → Debezium → Kafka → dispatcher → Redis before judging could start, instead of one direct enqueue.
6. **More load on the replication slot.** Every submission, not just every result, would flow through the slot, which makes the slot-growth risk (§3.8) more serious.

Debezium is used where it fits: on the events path (§3.8), where an outage only delays the leaderboard.

---

## 7. Deployment: fully local

Everything, including Postgres and Redis, runs in Docker Compose on one machine. One command starts the whole system:

```bash
docker compose up -d --scale api=3 --scale worker=4
```

| Was (cloud) | Becomes (local container) |
|---|---|
| Vercel (API) | `api` ×3 behind `nginx` |
| Upstash Redis | `redis-primary` + 2 replicas + 3 Sentinels |
| Supabase Postgres | `postgres:16` with `wal_level=logical`, data on a named volume |
| PM2 | Docker Compose `--scale`, or workers on a local k3d cluster with KEDA (Phase 6, §7.3) |
| — (new) | `migrate` (one-shot: applies `migrations/`, then exits; `api` and `worker` wait for it) and `judge-image` (build-only: builds the sandbox image) |
| — (new) | `kafka` (KRaft mode, no ZooKeeper), `kafka-connect` (Debezium), `leaderboard`, `reconciler`, `prometheus`, `grafana`, `jaeger` |

Workers mount the host Docker socket to start sandboxes, plus a job directory at the same path on host and container (see `DEMO.md` §A.4 for why). The worker container runs as root, because the socket's group id differs between machines. That adds no access: anything that can use the socket already controls the host's Docker daemon. Contestant code never runs in the worker container, only in the sandbox (§3.6).

### 7.1 Why fully local

1. **Chaos testing needs control.** Every failure in §4 has to be triggered on demand: you can `docker kill` a local Redis primary, but not Upstash's or Supabase's.
2. **The design needs infrastructure settings managed services restrict.** Debezium needs `wal_level=logical` and a replication slot. Sentinel needs Redis replicas you run yourself.
3. **No usage billing.** Upstash bills per Redis command, and BullMQ workers send commands constantly, even when idle.
4. **Benchmarks measure the design, not the network.** No 20–60 ms internet round-trips mixed into latency numbers.
5. **Reproducible by anyone.** `git clone` + `docker compose up` runs the whole system: no accounts, keys or bills.
6. **Serverless doesn't fit.** Vercel functions can't hold Redis connections or run as replicas behind your own load balancer.

**Trade-offs:**
- **No managed backups or HA for Postgres.** Covered by a named volume + nightly `pg_dump`; listed in §4.7.
- **Laptop resources.** About 4–5 GB of RAM for the full stack (Kafka + Kafka Connect are the largest), plus 128 MB per running sandbox. 16 GB of RAM is comfortable.
- **No public URL by default.** See §7.3.

### 7.2 Code change: `supabase-js` → `pg`

The local stack uses a plain `postgres:16` container rather than `supabase start`:
- **Advisory locks need a persistent connection.** `supabase-js` sends each call over HTTP through PostgREST and pooled connections. A session-level `pg_try_advisory_lock` would be taken and released per request, or left on a random pooled connection, so the reconciler's lock wouldn't protect anything.
- **Debezium connects to Postgres directly anyway.**
- **Lighter.** The local Supabase stack starts around 10 containers (auth, storage, realtime, Studio, …) that this project doesn't use. One Postgres container is about 100 MB.
- **More natural code.** Real transactions, `LISTEN/NOTIFY` and pool settings, instead of wrapping everything in RPC functions.

The change is small. Supabase code lives only in `src/supabase.ts` and the result-saving block of `src/worker.ts`, and that block is being replaced by `commit_result` anyway. Schema changes are plain numbered SQL files in `migrations/`, applied by a small runner (`scripts/migrate.ts`, about 70 lines) instead of `node-pg-migrate` or `docker-entrypoint-initdb.d`. Each file runs in its own transaction, and the runner records it in `schema_migrations` with a checksum, so editing an applied migration is an error. A Postgres advisory lock makes concurrent runs safe. `initdb.d` was rejected because it only runs on an empty data volume, so later migrations would never apply to an existing database.

### 7.3 Optional: a live public URL

To get a link for the resume, run the **same `docker-compose.yml`** on one small cloud VM, with Nginx behind TLS (e.g. Caddy or Let's Encrypt). Local and deployed stay identical, which avoids the drift you'd get by mixing local code with managed services. **Deferred** (Phase 6). Going public needs more than TLS: an override that publishes only Caddy's ports (Docker's iptables rules bypass `ufw`), Nginx taking the client address from Caddy (otherwise every visitor shares one per-IP rate-limit bucket), and lower limits, since submissions are unauthenticated. Details in `IMPLEMENTATION_PLAN.md` Phase 6.

**Stretch (Phase 6):** Kubernetes on a local single-node k3d cluster for the **workers only** (`k8s/worker.yaml`); everything else stays in Compose, reached over `judge-net`. Rolling worker updates under load, and KEDA scaling workers on queue depth to show the system survives worker churn. The node uses the host's Docker socket for sandboxes, a local-only choice. A pod is Ready (`GET /ready`) only once its capacity check has passed and its BullMQ connection is up, so a rolling update never counts a worker that can't take jobs yet. Pods get the cluster's DNS search domains only (`dnsPolicy: None`): inherited from the host, a network's search domain made every lookup of a Compose service name wait 4 s for the router. Kubernetes doesn't see the sandboxes, so the core cap stays with the worker's capacity check, which in a pod counts the worker pods on its node, draining ones included, and waits for drains instead of oversubscribing (§3.6 rule 4). Measured: `docs/benchmarks.md`, Phase 6.

---

## 8. Verification & Metrics

> The step-by-step live demo of these tests (on one laptop) is in [`DEMO.md`](DEMO.md).

- **Load test (`load_test.py`; `--rate` covers constant arrival, so no k6):** submission acceptance latency (p50/p95/p99), throughput (submissions/min), and end-to-end time to verdict, measured as worker count grows (1 → 2 → 4 → 8 nodes) to show horizontal scaling.
- **Chaos tests**, one per failure in §4, run during a load test:
  - kill the Redis primary
  - kill a worker mid-judge
  - stop Kafka for 2 minutes
  - kill Kafka Connect mid-run (Debezium should resume from its saved position)
  - stop Debezium for 10 minutes and watch replication-slot WAL size and the leaderboard catching up
  - pause a worker (`docker pause`) past its lease so another worker takes over
  - restart the leaderboard service and wipe its Redis key
- **Checks after each chaos run:**
  - every `submission_log` row ends up `DONE` or `FAILED`
  - **0 lost submissions**
  - every best score equals the maximum computed offline from all verdicts
  - every `DONE` row has exactly one `event_outbox` row
  - the Redis leaderboard matches the `submissions` table
  - every consumer group has committed every event on the topic (lag 0). Matching values alone can hide a dead leaderboard consumer when the unapplied events don't beat anyone's best (Phase 5 demo)
- **Overhead measurements:** submit insert cost, rate limiter cost per request, commit transaction cost, commit-to-Kafka lag (Debezium).

---

## 9. Roadmap

The task-by-task plan, with exit criteria for each phase, is in [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md). Summary:

| Phase | Scope | Done when |
|---|---|---|
| 0. Foundations | Fully local Docker Compose (Postgres + Redis), `pg` instead of `supabase-js`, containerised API and worker, cloud setup removed, tests, baseline numbers | Today's judge runs with `docker compose up` and no cloud accounts |
| 1. Correctness | `submission_log` + idempotent submit, `claim_submission` / `commit_result` (atomic max-merge, conditional `DONE`, outbox event), retry vs. verdict split, CPU-time limits, graceful shutdown | Concurrent and duplicate-run tests produce correct best scores and one result each |
| 2. Durability | Reconciler, Redis Sentinel, fault injection, first chaos tests | Killing Redis or a worker partway through a run loses 0 submissions |
| 3. Scale | Nginx + N APIs + N workers, distributed rate limiter, backpressure, scaling benchmark | Throughput scales with worker count; limits hold across replicas |
| 4. Events | Kafka, Debezium outbox connector, leaderboard service with packed rank value, WebSocket push | Stopping Kafka or Debezium loses 0 events; leaderboard rebuilds correctly |
| 5. Operations & demo | Prometheus, Grafana, OTel tracing, structured logs, chaos suite, `verify` script, demo mode | The `DEMO.md` rehearsal passes; end-to-end trace for one submission |
| 6. Stretch | Kubernetes (local k3d) + KEDA for the workers, out-of-process measurement; public URL and second machine deferred | Rolling worker update mid-load loses 0 submissions; workers scale on queue depth without losing jobs; same verdicts and scores after the driver rewrite |
| 7. Demo recording | Full `npm run demo` recording and README GIF | The GIF is in the README; the recorded run's `verify` passes |
