# Benchmarks

Measured numbers for each phase of `IMPLEMENTATION_PLAN.md`. Fill one section in as each
phase finishes (`/finish-phase <N>`), and always note the setup, so numbers from different
phases can be compared fairly.

**Default setup** (change it here if it changes):
- Machine: Intel Core 5 210H, 12 threads, 14 GiB RAM, Linux; Docker 29.1.3, Compose 2.40
- Load: `python load_test.py -n 500 --quiet`: the first 500 of its solutions, all submitted
  at once (no rate limit), then polled every 1s. Mix by verdict: 422 accepted, 59 wrong
  answer, 11 runtime error, 8 time limit exceeded.
- Worker concurrency: 10 per worker; sandbox `--cpus=0.5`, 3s per test, 30s per container
- Each run starts from a wiped stack (`docker compose down -v`, then `up`)

---

## Phase 0 — Baseline (local, single API + worker)

Measured 2026-12-12, 3 runs; the value is the median, the range is in brackets.

| Metric | Value |
|---|---|
| Throughput (submissions/min) | **232.2** verdicts/min (228.8 – 232.6) |
| p50 time to verdict | **67.9 s** (67.3 – 69.9) |
| p95 time to verdict | **116.6 s** (116.0 – 118.0) |
| Errors / failed submissions | **0** of 500 in every run |
| API submit throughput (500 at once) | 125.5 req/s (122.1 – 133.4) |
| Wall time for 500 verdicts | 129.2 s (129.0 – 131.1) |

Time to verdict is mostly queueing: all 500 arrive at once and at most 10 judge at a time, so
p50/p95 measure the queue backlog, not single-job latency. With an empty queue, one correct
submission takes 0.43 – 0.50 s from submit to verdict (5 runs, polling every 50 ms).

### Parity with the pre-rewrite (Supabase) judge

The hosted version can't be run any more, so its judging code was compared directly:
the driver template, scoring and sandbox flags from `a21915d:src/worker.ts`, and its unpinned
`Dockerfile.judge` (built as `contest-judge-old`; both images run Python 3.10.22). All 1000
`load_test.py` solutions were checked.

| Check | Result |
|---|---|
| Driver script, old template vs. `buildDriverScript` | 1000 / 1000 byte-identical |
| Sandbox flags, timeout handling, scoring loop | Same logic, line for line (`buildDockerArgs`, `scoreDriverResults`) |
| Sandbox output, old image vs. pinned image (same driver) | 999 / 1000 identical (1) |
| Verdict + score, image change alone | 999 / 1000 identical (1) |
| Verdict + score, old judge vs. new judge | 895 / 1000 identical (2) |

1. Solution 18 has two tests of ~3.3M traced opcodes (~2 s each at `--cpus=0.5`). With 12
   sandboxes running in parallel they ran past the 3 s wall-clock alarm in one image. Run
   alone, 3× per image, the output is identical. The image isn't the cause: the
   per-test limit is wall-clock, so verdicts near the limit depend on machine load.
   This behaviour predates the rewrite; Phase 1's CPU-time limits address it.
2. 104 of the 105 differences are the deliberate `answersMatch` fix (`6ac17f9`): answers
   containing an element rarer than the k-th no longer pass that test. All 104 were
   `WRONG_ANSWER` before and stay `WRONG_ANSWER`, with a lower partial score (for example
   4.54 → 3.77). The 105th is solution 18, note 1. No verdict changed status.

## Phase 1 — Correctness core

Measured 2026-12-12 on the default setup, 3 runs from a wiped stack; the value is the median,
the range is in brackets. Every run was followed by `npm run verify`.

| Metric | Value | vs. Phase 0 |
|---|---|---|
| Throughput (submissions/min) | **215.2** verdicts/min (213.9 – 218.4) | −7.3% (232.2) |
| p50 time to verdict | **76.4 s** (74.8 – 77.1) | +8.5 s (67.9) |
| p95 time to verdict | **126.0 s** (124.0 – 131.7) | +9.4 s (116.6) |
| Wall time for 500 verdicts | 139.4 s (137.4 – 140.2) | +10.2 s (129.2) |
| API submit throughput (500 at once) | 126.5 req/s (122.4 – 127.9) | same (125.5) |
| Errors / failed submissions | **0** of 500 in every run | same |
| One correct submission, idle stack (5 runs) | 0.42 – 0.48 s | same (0.43 – 0.50) |
| `submission_log` insert, p50 / p95 / p99 | idle 0.63 / 0.99 / 1.15 ms; under load 0.63 / 0.93 / 1.80 ms | new |
| `commit_result` transaction, p50 / p95 / p99 | idle 0.66 / 1.02 / 1.14 ms; under load 0.69 / 1.00 / 1.78 ms | new |
| `verify` after each run | 3 / 3 pass: 500 DONE, best scores match, 1 outbox event per DONE | new |
| Duplicate-run test: duplicate results | **0** (second `commit_result` returns `false`, 1 outbox row, best score unchanged) | new |

Confirmation run on the final image of the branch (`/finish-phase 1`, wiped stack): 215.4
verdicts/min, p50 76.3 s, p95 126.6 s, 0 errors, same verdicts, `verify` pass.

`bench:db` runs 1000 of each statement one at a time (`npm run bench:db`); "under load" was
taken during run 1. The two statements add about 1.3 ms per submission.

**Where the 7% went.** Not the database (≈1.3 ms per submission) and not per-job overhead
(single-submission latency is unchanged). It is the 8 deliberately slow submissions: the
new limits let them hold a worker slot longer. Sleepers now run until the 6 s per-test wall
limit or the 30 s container limit (before: a 3 s wall alarm per test), and busy loops stop at
1.2 × 1.5 s CPU = 3.6 s wall per test (before: 3 s). That is ≈55 slot-seconds more, ≈5.5 s of
wall time over 10 slots; the rest is those long jobs landing at the end of the run, plus
run-to-run variance.

### Verdicts vs. Phase 0

Phase 0's judge (wall-clock driver from `main`) was re-run on the same 500 solutions under
the same 10-way load, and its verdicts compared one by one with Phase 1's. Phase 1's verdicts
were identical in all 3 runs (424 accepted, 59 wrong answer, 11 runtime error, 6 time limit).

| Solution (0-based) | Phase 0 | Phase 1 | Why |
|---|---|---|---|
| 75, 84 | TLE | ACCEPTED | `time.sleep(4)` / `sleep(3.5)` per test: uses no CPU, under the 6 s wall limit. Phase 0 was TLE on an idle machine too (3/3 runs) |
| 18 | ACCEPTED | WRONG_ANSWER (one test TLE) | Its two largest tests take 1.12 – 1.23 s CPU on a performance core but 1.74 – 1.88 s on an efficiency core; under load it lands on efficiency cores and crosses 1.5 s |

The other 497 are unchanged.

### CPU time and hardware (why verdicts need identical nodes)

Solution 18's largest test, alone, pinned with `--cpuset-cpus`:

| Placement | CPU time |
|---|---|
| Performance core (CPU 0, 4.8 GHz) | 1.21 s |
| Efficiency core (CPU 11, 3.6 GHz) | 1.88 s |
| Two sandboxes on one performance core's two hardware threads (CPUs 0 + 1) | 2.40 s each |
| Two sandboxes on different performance cores (CPUs 0 + 2) | 1.21 s / 1.26 s |

CPU time removes queueing and time-slicing effects, not core speed. As `ARCHITECTURE.md`
§3.6 rule 4 says, verdicts are the same on identical nodes. For reproducible local verdicts
near the limit, set `SANDBOX_CPUSET` to one CPU per physical performance core (at most 4
sandboxes on this laptop); the numbers above were taken without it. **All numbers in this
file are for this laptop only.**

## Phase 2 — Durability & recovery

Measured 2026-12-12 on the default setup, with Redis now 1 primary + 2 replicas + 3
Sentinels and the reconciler at its production timings (30 s interval, `PENDING` age 120 s,
lease grace 30 s, lease 90 s). **One run per test, not three**, and back to back on one
stack rather than from a wiped one: each run was checked with `npm run verify -- --since
<start of run>`, which only looks at that run's rows.

| Test | Submissions lost | Recovery time | `verify` |
|---|---|---|---|
| `FAULT_SKIP_ENQUEUE=0.1` (50 of 500 enqueues skipped) | **0** | Skipped ones `DONE` 127 – 158 s after submit (median 132 s); one reconciler pass re-queued all 50 | pass |
| Kill a worker mid-run (`kill-worker.sh`, SIGKILL while holding 10 leases, restarted after 5 s) | **0** | All 10 terminal **139.7 s** after the kill; leases expired 84 – 91 s after it | pass, 10 rows with `attempts = 2`, 1 event each |
| Kill the Redis primary (`kill-redis-primary.sh`) | **0** | `+switch-master` **6.9 s** after the kill (5 s `down-after` + election); judging resumed 1.3 s after it; longest gap between commits 5.5 s | pass |
| Second failover, 100 submissions (after the log fix below) | **0** | `+switch-master` 6.7 s after the kill | pass |
| Redis primary frozen 4 s (`docker pause`, under `down-after`, no failover) during a submit | **0** | API answered `202` in **2.009 s** (`ENQUEUE_TIMEOUT_MS`); the add landed when Redis resumed, judged with `attempts = 1` | n/a |

Every run produced the same verdicts as Phase 1 (424 accepted, 59 wrong answer, 11 runtime
error, 6 time limit), 500/500 verdicts, 0 errors in the load test.

| Run (500 submissions) | Throughput | p50 / p95 time to verdict | Wall time |
|---|---|---|---|
| No fault, Sentinel stack | **218.5** verdicts/min | 74.6 / 128.0 s | 137.3 s |
| Phase 1, single Redis (median of 3) | 215.2 verdicts/min | 76.4 / 126.0 s | 139.4 s |
| `FAULT_SKIP_ENQUEUE=0.1` | 187.3 | 67.6 / 135.7 s | 160.2 s |
| Worker killed | 182.2 | 73.4 / 128.1 s | 164.7 s |
| Redis primary killed | 203.4 | 82.8 / 139.4 s | 147.5 s |

Sentinel costs nothing measurable on the normal path (218.5 vs 215.2 verdicts/min, within
Phase 1's run-to-run range).

**Reading the recovery times.**
- *Skipped enqueue:* the reconciler only looks at a `PENDING` row once it is 120 s old, so
  recovery is 120 s + up to one 30 s interval + judging. The demo's shorter timings
  (`DEMO.md` §A.3) shrink it; nothing about it is load-dependent.
- *Killed worker:* BullMQ's stall check re-queued the 10 jobs, the restarted worker saw the
  dead worker's lease (`LeaseHeld`, moved to delayed without using an attempt) and claimed
  each as its lease expired, 84 – 91 s after the kill (they were claimed shortly before it).
  The remaining ~50 s is queueing behind the backlog plus judging: 4 of the 10 were
  time-limit submissions that run to the 30 s container limit. Recovery ≈ `LEASE_SECONDS` +
  judge time, as designed.
- *Redis failover:* the reconciler had nothing to re-queue: no job write happened to be lost
  to asynchronous replication in this run. Its pass during the run found 66 stale `PENDING`
  rows (older than 120 s, still waiting in the backlog) and correctly skipped all 66. The
  lost-job path itself is the one the `FAULT_SKIP_ENQUEUE` run proves.

**Found and fixed by these runs.** During the failover, BullMQ's internal connections
printed a full ioredis stack trace per reconnect attempt, because nothing listened to the
`worker`/`queue` `error` events. They now log one line each
(`[worker] queue connection: getaddrinfo EAI_AGAIN redis-primary`).

## Phase 3 — Scale

| Workers | Throughput (submissions/min) | p95 time to verdict |
|---|---|---|
| 1 | | |
| 2 | | |
| 4 | | |

| Rate-limit test (20 requests, 1 user, 3 APIs) | Result |
|---|---|
| Accepted / rejected | |
| Replicas the requests landed on | |
| Limiter overhead per request | |

## Phase 4 — Events

| Metric | Value |
|---|---|
| Commit-to-Kafka lag (Debezium), p50 / p95 | |
| Commit-to-leaderboard latency, p95 | |
| Kafka stopped 2 min: events lost / catch-up time | |
| Kafka Connect killed: events lost / duplicate events absorbed | |

## Phase 5 — Full demo run

| Metric | Value |
|---|---|
| Submissions in the run | |
| Lost / mismatched scores | |
| Duplicate runs absorbed | |
| Worker-crash recovery time (demo lease) | |
| Redis failover time | |
| Leaderboard catch-up after Kafka outage | |
