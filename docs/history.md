# History: the original hosted judge (before the distributed rewrite)

These sections were the README of the first version, which ran on Supabase, Upstash,
Vercel and PM2 for GDG VIT Chennai's speed-coding event. They are kept as the project's
history: the problems listed here are what the rewrite (`ARCHITECTURE.md`,
`IMPLEMENTATION_PLAN.md`) set out to fix. Section numbers are the original ones.

## 2. Edge Cases & Failure Handling

| Scenario | Handling |
|---|---|
| Infinite loop / `while True` | The per-test CPU timer stops that test (`TIME_LIMIT_EXCEEDED`) and the run moves on; code that catches or disarms the timer still gets TLE from its measured CPU time, and `RLIMIT_CPU` kills it if it loops forever |
| Memory overflow | `--memory=128m` + `--read-only` container; Docker OOM-kills the container, surfaced as `RUNTIME_ERROR` |
| Memory/fork leaks, fork bombs | `--pids-limit=20` caps process count inside the container |
| Malformed / non-JSON driver output | Caught explicitly, reported as `RUNTIME_ERROR: Malformed driver output` instead of crashing the worker |
| Missing result for a test index (driver died mid-run) | Treated as a failure for that specific test only; remaining tests still evaluated |
| Unsupported language | Rejected before a container is even spawned (`Unsupported language: ${language}`) |
| Unknown `problemId` | Rejected at the API layer (`400`) before hitting the queue |
| Process preemption / worker crash mid-job | The row stays `RUNNING` with a lease; BullMQ stall detection re-queues the job, and the next worker claims it once the lease expires. A second run can't double-commit: `commit_result` only commits once |
| Concurrent submissions from the same user | `commit_result` max-merges inside one transaction, so the best score is right whatever order results arrive in (tested with 50 concurrent commits) |
| Zero-score submissions | Explicitly **not** inserted into `submissions` — a broken/failed submission never creates or clobbers a leaderboard row |
| Client retries a submit | Same `Idempotency-Key` returns the same submission; it is judged once |
| Docker daemon, disk or database failure | `InfraError`: lease released, BullMQ retries with backoff; after the last attempt the row is `FAILED` / `SYSTEM_ERROR`, never a fake `RUNTIME_ERROR` |
| High concurrency load | Workers × `WORKER_CONCURRENCY` (default 4) Docker executions, capped at one per physical core of the machine (a worker beyond that refuses to start); validated with `load_test.py` (500 concurrent submissions) and `npm run verify` (`docs/benchmarks.md`) |

---

## 3. Access Control

This is a hackathon/event-scoped prototype, so access control is deliberately minimal —
noted here explicitly rather than overstated:

- The API is **unauthenticated** — any client that has the URL can `POST /api/submit`.
  There is no API key, session, or per-user rate limit at the HTTP layer.
- `user_id` is **client-supplied** in the request body and trusted as-is; it is only
  used as an upsert key against the `submissions` table, not as an identity/auth token.
- Isolation is enforced at the **execution layer, not the API layer**: contestant code
  can't affect other submissions or the host because of the Docker sandbox constraints
  in §1 (no network, capped memory/CPU/PIDs, read-only filesystem), not because of
  request-level auth.
- Supabase access uses the **publishable (anon) key** from the client (`src/supabase.ts`),
  scoped by the project's Row Level Security policies rather than a service-role key —
  the service role key is never exposed to the API/worker process boundary that faces
  the public internet.
- **Known gap / next step**: a per-participant submission token or simple rate limit on
  `/api/submit` would be the natural next hardening step for a longer-running or
  higher-stakes deployment.

---

## 4. Architecture Note: Why the Deployment Looks the Way It Does

The original design (see whiteboard sketch in `/docs` if included) was:

```
Client → DormHost API server → Redis/BullMQ queue → Code evaluation workers (Docker) → Supabase
```

The actual deployed shape ended up **splitting the queue and the workers onto different
infrastructure**, for reasons documented in §5 — in short: i was struggling to get DormHost (the API host) to create workers tha create docker containers and am not sure if its possible on the service, so only the machine running the PM2 worker processes are Docker-capable,
and both sides talk to each other only through the shared Upstash Redis queue:

```
Client → DormHost (API only) → Upstash Redis (BullMQ queue) → Docker-capable worker host (PM2, 4 processes) → contest-judge container → Supabase
```

---

## 5. Struggles & How They Were Resolved

### Deployment & infrastructure
- **Shared queue confusion**: moving from local Redis to hosted Upstash Redis meant
  the API and worker no longer had an implicit local-only boundary — a worker running
  anywhere that pointed at the same `REDIS_URL` would start consuming the same BullMQ
  queue. Early on, DormHost was running **both** the API and a worker
  (`start.sh` originally launched `start:worker` and `start:api` together), so the
  DormHost-hosted worker was pulling jobs off the same queue as the Docker-capable
  workers.
- That DormHost-hosted worker then failed every job with `spawn docker ENOENT`, because
  DormHost's runtime has no Docker daemon available to it — it can host a Node process,
  but it can't exec `docker run`.
- **Fix**: split the two concerns explicitly — DormHost only ever runs `start:api`
  (`npm run start:api`), and the judging workers run separately, under PM2, on a host
  that actually has Docker. `REDIS_URL` is the only thing connecting them. The lesson
  that stuck: *"hosted BullMQ worker"* and *"Docker-capable worker"* are two different
  infrastructure requirements, and a platform that satisfies one doesn't imply it
  satisfies the other.

### Worker / queue debugging
- Chased why only some submissions were being processed/persisted, and why total row
  counts in `submissions` changed unpredictably between runs (5, 13, 17, 22...).
  Root cause traced back to the shared-queue issue above — jobs were sometimes being
  picked up by the Docker-incapable DormHost worker and failing silently from the
  client's point of view.
- Managing 4 PM2 worker processes (`WORKER_CONCURRENCY = 5` each) meant distinguishing
  a genuine worker crash/restart from an ordinary handled job failure (`RUNTIME_ERROR`,
  `TIME_LIMIT_EXCEEDED`) — the latter is expected and shouldn't be treated as an
  incident. This came down to reading PM2 restart counts and logs (`pm2 logs`,
  `pm2 list`) rather than inferring health from job outcomes.
- Confirmed via `pm2 env` / process inspection that `PATH` and Docker availability
  differed between hosts, which is what first pointed at the DormHost-worker theory.

### Docker / judge debugging
- Debugged an intermittent `spawn docker ENOENT` that turned out to be **environment-
  dependent** (present on DormHost, absent on the Docker-capable host), not a bug in
  `Dockerfile.judge` itself.
- Verified Docker was actually installed and on `PATH` on the correct host with
  `which docker` (`/usr/bin/docker`), and verified Node could spawn it successfully via
  `execFile` in isolation before trusting the full worker pipeline.
- Once confirmed the failure happened *before* the `contest-judge` image even started a
  container, the search moved off `Dockerfile.judge` entirely and onto the host/
  environment split — the actual fix.
- At full load (4 workers × 5 concurrency), that's up to 20 simultaneous
  `docker run` executions — validated deliberately rather than assumed safe.

### Scoring / submissions
- Designed partial scoring instead of all-or-nothing so a submission that fails a later
  test case doesn't lose credit for the earlier ones it passed (see §1, "no early break").
- Explicitly excluded `score === 0` submissions from ever being written to `submissions`,
  so a broken run can't silently zero-out (or create noise around) a contestant's row.
- Built the "is this attempt better?" comparison (`score`, then `instruction_count` as
  tiebreaker) to reward efficiency, not just correctness, once a contestant is already
  passing.
- Some of the "missing" rows turned out to be intentional exclusions (zero-score
  submissions), not lost data — this took cross-checking worker logs against the
  `submissions` table to confirm.

### Local vs. cloud testing
- Rewrote `load_test.py` to target the deployed DormHost URL instead of `localhost:3000`.
- Needed a way for evaluators to run the load test **without cloning the full repo**;
  settled on piping the raw file straight from GitHub:
  ```bash
  curl -s https://raw.githubusercontent.com/bilalmohammed-prog/GDG_coding_contest/main/load_test.py | python3
  ```
- Hit Debian/Ubuntu's PEP 668 "externally-managed-environment" error installing
  `httpx` globally; resolved by installing into a virtualenv or with
  `pip install httpx --break-system-packages` on the evaluator's machine.

### Process / tooling
- Learned the PM2 basics for managing the worker fleet (`pm2 start`, `pm2 stop all`,
  `pm2 restart all`, `pm2 logs`).
- `./start.sh: Permission denied` on a fresh checkout — fixed with `chmod +x start.sh`
  (git doesn't always preserve the executable bit across clone/upload).
- Clarified the difference between `start.sh` (runs worker + API together, meant for a
  single-host/all-in-one setup — not what's used in the final split deployment),
  `npm start` (aliases to `start:api` only), `start:api`, and `start:worker`.
- DormHost's deployment detection needed an actual `"start"` script in `package.json`
  to recognize the project as a runnable Node service — added `"start": "npm run start:api"`.
- Debugged Redis connection-string formatting, including a subtle bug where a trailing
  quote got percent-encoded into the `REDIS_URL` env var itself (`%22`), which
  `ioredis` failed to parse silently until traced back through the raw env value.

**Overall**, the central lesson was architectural: a system built and tested locally
with Docker available everywhere doesn't decompose cleanly the moment Redis, the API,
and the workers get split across environments with different capabilities. Making that
split explicit (API-only host vs. Docker-capable worker host, connected only via the
Upstash queue) was the actual fix underlying most of the individual bugs above.
