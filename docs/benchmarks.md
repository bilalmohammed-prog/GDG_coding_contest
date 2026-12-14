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
lease grace 30 s, lease 90 s). Confirmation runs for `/finish-phase 2`: **one wiped stack**
(`docker compose down -v`, then `up`), then the four runs back to back, each checked with
`npm run verify -- --since <start of run>`, which only looks at that run's rows. One run
per test; the development runs earlier the same day gave the same picture (in brackets).

| Test | Submissions lost | Recovery time | `verify` |
|---|---|---|---|
| `FAULT_SKIP_ENQUEUE=0.1` (39 of 500 enqueues skipped) | **0** | Skipped ones `DONE` 148 – 159 s after submit (median 150.5 s); one reconciler pass re-queued all 39 [dev run: 50 skipped, 127 – 158 s] | pass |
| Kill a worker mid-run (`kill-worker.sh`, SIGKILL while holding 10 leases, restarted after 5 s) | **0** | All 10 terminal **127.1 s** after the kill [dev run: 139.7 s] | pass; 10 rows with `attempts = 2`, 1 event each, 0 duplicate results |
| Kill the Redis primary (`kill-redis-primary.sh`) | **0** | `+switch-master` **6.3 s** after the kill (5 s `down-after` + election) [dev runs: 6.9 s, 6.7 s]; longest gap between commits 4.5 s | pass |
| Redis primary frozen 4 s (`docker pause`, under `down-after`, no failover) during a submit (dev run) | **0** | API answered `202` in **2.009 s** (`ENQUEUE_TIMEOUT_MS`); the add landed when Redis resumed, judged with `attempts = 1` | n/a |

Every run produced the same verdicts as Phase 1 (424 accepted, 59 wrong answer, 11 runtime
error, 6 time limit), 500/500 verdicts, 0 load-test errors.

| Run (500 submissions) | Throughput | p50 / p95 time to verdict | Wall time | API submit |
|---|---|---|---|---|
| Phase 0 baseline (single Redis, wall-clock limits) | 232.2 verdicts/min | 67.9 / 116.6 s | 129.2 s | 125.5 req/s |
| Phase 1 (median of 3) | 215.2 | 76.4 / 126.0 s | 139.4 s | 126.5 req/s |
| **Phase 2, no fault** (Sentinel stack) | **216.2** [218.5] | 74.9 / 127.6 s | 138.8 s | 134.2 req/s |
| Phase 2, `FAULT_SKIP_ENQUEUE=0.1` | 183.3 | 76.4 / 152.5 s | 163.7 s | 125.6 req/s |
| Phase 2, worker killed | 196.6 | 77.0 / 132.7 s | 152.6 s | 126.8 req/s |
| Phase 2, Redis primary killed | 204.2 | 81.2 / 131.1 s | 146.9 s | 131.9 req/s |

**vs. Phase 1 and Phase 0.** Sentinel and the reconciler cost nothing measurable on the
normal path: 216.2 verdicts/min against Phase 1's 215.2 (its runs ranged 213.9 – 218.4).
The gap to Phase 0 (−7%) is Phase 1's, explained there (the slow submissions hold slots
longer under CPU-time limits). The fault runs are slower only by their recovery time: the
recovered submissions finish last, after the normal backlog.

**Reading the recovery times.**
- *Skipped enqueue:* the reconciler only looks at a `PENDING` row once it is 120 s old, so
  recovery is 120 s + up to one 30 s interval + judging. The demo's shorter timings
  (`DEMO.md` §A.3) shrink it; nothing about it depends on load.
- *Killed worker:* recovery ≈ `LEASE_SECONDS` (90 s) + queueing + judging. BullMQ's stall
  check puts the dead worker's jobs back in the queue; whoever claims one must wait for the
  90 s lease. Both paths of `ARCHITECTURE.md` §4.3 were seen: in the dev run the jobs came
  back before their leases expired, so each claim saw `LeaseHeld`, moved to delayed without
  using an attempt, and claimed 84 – 91 s after the kill; in the confirmation run they came
  back through the backlog only after expiry and were claimed directly. The rest is
  judging: time-limit submissions run to the 30 s container limit.
- *Redis failover:* in neither failover run was a job write lost to asynchronous
  replication, so the reconciler had nothing to re-queue. Its pass during the run found
  45 stale `PENDING` rows (older than 120 s, still waiting in the backlog) and correctly
  skipped them. The lost-job recovery path itself is what the `FAULT_SKIP_ENQUEUE` run proves.

**Found and fixed by these runs.** During a failover, BullMQ's internal connections
printed a full ioredis stack trace per reconnect attempt, because nothing listened to the
`worker`/`queue` `error` events. They now log one line each
(`[worker] queue connection: getaddrinfo EAI_AGAIN redis-primary`).

## Phase 3 — Scale

Measured 2026-12-12 on the same laptop (Intel Core 5 210H: 4 performance cores with 2
hardware threads each + 4 efficiency cores = 12 threads), 3 API replicas behind Nginx,
default settings except `RATE_LIMIT_IP_PER_MIN` / `RATE_LIMIT_IP_BURST` = 100000 (the load
test sends everything from one IP). Each worker runs 10 sandboxes (`WORKER_CONCURRENCY=10`,
as in every earlier phase), each sandbox `--cpus=0.5`. Same 500 solutions as before, sent
at once; `npm run verify -- --since <start>` after every run. One run per row.

### Scaling: 1 → 2 → 4 workers

| Workers | Throughput (verdicts/min) | p50 / p95 time to verdict | Wall time | Host CPU busy (median / max) | Verdicts (acc / WA / RE / TLE) | `verify` |
|---|---|---|---|---|---|---|
| 1 | **211.0** | 76.0 / 128.3 s | 142.2 s | 58% / 69% | 424 / 59 / 11 / 6 | pass |
| 2 | **282.4** (+34%) | 53.4 / 97.0 s | 106.2 s | 95% / 98% | 424 / 59 / 11 / 6 | pass |
| 4 | **291.0** (+3%) | 53.3 / 95.6 s | 103.1 s | 99% / 99% | **414 / 69** / 11 / 6 | pass |

Spread (from the load-test summary): every run split the 500 submits **167 / 167 / 166**
over the 3 API replicas; jobs split **254 / 246** over 2 workers and **129 / 129 / 125 /
117** over 4. 0 load-test errors, 0 rows claimed twice.

**Where the laptop's CPU becomes the limit: between 1 and 2 workers.** One worker's 10
sandboxes at 0.5 CPU each want ~5 CPUs and keep the host 58% busy; two workers already
pin it at 95%, so the second worker adds only 34%, and the 3rd and 4th add 3%. That
flattening is the hardware, not the design: the workers share nothing but the queue and
Postgres, both idle by comparison. On separate machines each worker would bring its own
CPUs. Phase 1's 1-worker throughput was 215.2 verdicts/min; 211.0 here (Nginx, 3 APIs,
the rate limiter) is within its run-to-run range (213.9 – 218.4 then; one run now).

**Oversubscribing the CPU changes verdicts near the time limit.** At 4 workers (40
sandboxes × 0.5 CPU = 20 CPUs wanted from 12 threads), 10 submissions that were ACCEPTED
at 1 and 2 workers got one test over the 1.5 s CPU limit (solutions 142, 150, 158, 214,
293, 345, 353, 385, 417, 457, all "Time Limit Exceeded on test case 6/7"; with the other
tests passed the verdict is WRONG_ANSWER with partial credit). This is the effect measured
in Phase 1 ("CPU time and hardware"): sandboxes land on efficiency cores (1.88 s vs 1.21 s)
and on a busy hyper-thread sibling (2.40 s). CPU time removes queueing effects, not core
sharing. So identical nodes are not enough for reproducible verdicts: a node must also not
run more sandbox CPU than it has physical cores (`ARCHITECTURE.md` §4.7). Scores of the
unaffected submissions don't change (opcode counts).

### Confirmation runs (`/finish-phase 3`, same day, same stack, not wiped)

Each exit criterion run again, after all the code changes, each checked with
`npm run verify -- --since <start of run>`. `npm test`: 122/122 pass.

| Exit criterion | Run | Result |
|---|---|---|
| Requests spread over all API replicas, jobs over all workers | 500 submissions, 3 APIs, 4 workers | APIs **167 / 167 / 166**; workers **129 / 125 / 125 / 121**; 500/500 verdicts, 0 errors, `verify` pass |
| 20 requests from one user accept exactly the bucket size across 3 replicas | `scripts/rate-limit-burst.sh 20`, default limits (burst 3) | **3 × `202`, 17 × `429`**; 1 accepted + 5–6 rejected on each of the 3 replicas |
| Above the threshold, new submits get `429`/`503` instead of growing the backlog | `QUEUE_MAX_WAITING=100`, 1 worker, `--rate 20 --duration 60` | **301 × `202`, 899 × `503`**, 0 errors; waiting count 99 – 112 (max 112) for the whole minute; `verify` pass |
| Scaling numbers recorded | | Table above, plus this run: 4 workers **300.3** verdicts/min, p50 / p95 51.6 / 93.2 s |

The confirmation 4-worker run had **7** near-limit verdict flips (417 accepted vs 424),
the first run 10: how many cross the limit depends on which cores the sandboxes land on.

The backpressure confirmation run spread submits 430 / 430 / 340 over the APIs, not
evenly: the run recreated the API containers (to apply `QUEUE_MAX_WAITING`), Nginx's
first lookup failed while no `api` container existed, and it kept a removed container's
address for ~25 s. 14 requests timed out connecting to it (then 2 s,
`proxy_connect_timeout`) and were resent to a live replica; none failed. Fixed after
these runs: see "Nginx re-resolution" below.

### Final verification, after the late changes (same day, final code `3ec3304` + docs)

The confirmation runs above predate four changes (Nginx variable `proxy_pass`, the
concurrency guard with `WORKER_CONCURRENCY` 10 → 4, the load-test in-flight cap, the
bench tooling), so every exit criterion was run again on the final code, at a setting the
guard allows: 3 APIs, 4 workers × 2 sandboxes = 8 physical cores (all 4 workers start).

| Check | Result |
|---|---|
| `npm test` | 132 / 132 pass |
| 20 submits from one user (`rate-limit-burst.sh`) | **3 × `202`, 17 × `429`**, 1 accepted on each of the 3 replicas |
| Spread + end-to-end judging, `load_test.py -n 200` | APIs **67 / 67 / 66**; workers **63 / 50 / 47 / 40**; 200/200 verdicts, 0 errors, `verify` pass. 158.4 verdicts/min, p50 / p95 43.4 / 72.8 s (8 sandboxes; not comparable with the 10-per-worker runs). **All 200 verdicts identical** to the same code in the 1-worker baseline run |
| Backpressure: `QUEUE_MAX_WAITING=50`, 1 worker × 2, 20 submits/s for 20 s | **77 × `202`, 323 × `503`**, 0 errors; waiting count 50 – 58 (max 58) while sending; `verify` pass |

### Against earlier phases (500 submissions, 1 worker unless stated)

| Run | Throughput (verdicts/min) | p50 / p95 time to verdict | Errors |
|---|---|---|---|
| Phase 0 baseline (single API and Redis, wall-clock limits) | 232.2 | 67.9 / 116.6 s | 0 |
| Phase 1 (median of 3) | 215.2 | 76.4 / 126.0 s | 0 |
| Phase 2, no fault (Sentinel) | 216.2 | 74.9 / 127.6 s | 0 |
| **Phase 3, 1 worker** (Nginx, 3 APIs, limiter) | **211.0** | 76.0 / 128.3 s | 0 |
| **Phase 3, 2 workers** | **282.4** (+30% vs Phase 0) | 53.4 / 97.0 s | 0 |
| **Phase 3, 4 workers** (2 runs) | **291.0, 300.3** (+25 – 29%) | 53.3 / 95.6 s; 51.6 / 93.2 s | 0 |

At one worker Phase 3 matches Phase 2 (−2%, inside run-to-run noise; Phase 1's three runs
spanned 4.5 verdicts/min): Nginx, three APIs and the limiter add no measurable cost to
judging. The gap to Phase 0 is Phase 1's (CPU-time limits, explained there). Extra
workers help until this laptop's CPU is full; past that, the gain needs more machines.

API submit rate during these bursts: 101, 96 and 92 req/s, below Phase 2's 134 req/s
through one API without Nginx. Investigated below ("The submit path"): the gap is the
load-test client, not Nginx, the replicas or the limiter.

### The submit path: what the 134 → 92 req/s gap was

Every earlier phase reported "API throughput" as 500 submits sent at once by
`load_test.py`, divided by the time until the last answer. Controlled runs on the same
day, with the workers stopped so nothing competes for CPU (3 runs per setup, 500 submits
each, `load_test.py --submit-only`):

| Setup (workers stopped) | Old client (500 in flight) | Fixed client (≤ 200 in flight) |
|---|---|---|
| S1 direct to 1 API, limiter off (Phase 2's path) | 158.0, 157.6, 158.4 req/s | 804, 882, 356* |
| S2 direct to 1 API, limiter on | 157.7, 156.0, 156.3 | |
| S3 Nginx + 1 API, limiter off | 159.3, 158.6, 159.5 | |
| — Nginx + 1 API, limiter on | | 804, 828, 825 |
| S4 Nginx + 3 APIs, limiter off | 156.0, 156.6, 154.1 | |
| S5 Nginx + 3 APIs, limiter on (Phase 3's path) | 156.8, 158.0, 157.0 | 814, 253*, 249* |

\* a run with a burst stall, see below. "Limiter on" runs every layer at full cost
(huge buckets, so nothing is rejected).

**1. The client was the bottleneck.** All five setups gave the same 154 – 159 req/s, and
tripling the API replicas added nothing, so the limit was shared. It was the client: one
Python process at 99% CPU, with an `httpx` pool of 200 connections. One client's rate
against how many submits it sends at once (2 runs each, Nginx + 3 APIs):

| Sent at once | 150 | **200** (pool size) | 250 | 300 | 400 | 500 |
|---|---|---|---|---|---|---|
| req/s | 670, 680 | **763, 788** | 634, 653 | 450, 458 | 246, 238 | 157, 158 |

Past the pool size, requests wait inside `httpx`'s pool, and the rate falls steeply with
how many wait. Two clients sending 250 each reached 526 – 583 req/s each at the same
time. `load_test.py` now caps requests in flight at the pool size (an `asyncio`
semaphore, polls included), and the same 500 submits run at **~800 – 880 req/s**.

**2. Nginx, 3 replicas and the limiter cost about 5 – 10% at saturation.** With the old
client every setup was within 154 – 159 req/s, but that client was the bottleneck, so
those runs couldn't show a server-side difference. The fixed-client runs above are thin
(one unstalled run for Phase 3's path), so the two paths were compared again on a
throwaway queue (`scripts/bench-submit.sh`, n = 200 to stay below the stall, 3 runs each,
no warm-up run, so run 1 is low in both):

| Path, 200 submits at once | Runs (req/s) | p50 latency |
|---|---|---|
| Direct to 1 API, limiter off (Phase 2's path) | 719, 745, 776 | 137 – 158 ms |
| Nginx + 3 APIs, limiter on (Phase 3's path) | 556, 662, 724; and 658, 745, 723 (E1, earlier) | 170 – 221 ms |

The ranges overlap, but Phase 3's path is consistently a little slower: median ~690 vs
745 req/s (run 3 vs run 3: 724 vs 776, −7%), and ~30 ms more p50 latency with 200 in
flight. These runs don't separate the causes. Candidates: the Nginx hop, which opens a
new TCP connection to a replica per request since the variable `proxy_pass` has no
keepalive, and the limiter's Redis calls (p50 0.10 ms per submit sequentially, but Redis
is single-threaded under 200 concurrent submits). Either way the submit path stays far
above what judging can absorb (~300 verdicts/min = 5/s).

**3. Judging load slows the client, and so the measured rate** (one set of runs, not
repeated: it needed real judging alongside). Old client, Nginx + 3
APIs, while workers judge a backlog: 136 – 142 req/s with 2 workers × 4 sandboxes (within
the core limit), **63 – 65 req/s** with 4 × 10 (CPU pinned), against 158 with nothing
judging. A CPU-bound client on the same machine loses CPU to the sandboxes. The 92 – 101
of the scaling runs fall in between: those bursts start before the sandboxes ramp up.

So Phase 0 – 2's "API throughput" figures (125 – 134 req/s) measured this client on a
machine that was also judging; they say little about the API. They stay as recorded, for
comparison under the same method.

**4. Burst stalls: closed, not reproduced.** With the fixed client, some runs of 500 had a stall: p95 1.6 –
1.8 s and max 1.7 – 1.9 s instead of ~0.5 s, which cut the rate to 250 – 295 req/s. Seen
in 3 of 9 runs above, and in 5 of 6 runs sent 2 s apart; the first run after a pause was
always clean. What it is not, checked during stalling runs:
- Redis: no latency event above 50 ms (`LATENCY LATEST`), empty slow log, no enqueue
  timeouts in the API logs.
- dropped connections: `ListenOverflows`, `ListenDrops`, `TCPReqQFullDrop` and
  `TCPBacklogDrop` stayed 0 on the host, in Nginx and in all 3 API containers.
- server-side TIME_WAIT reuse: the TIME_WAIT sockets are all client-side (0 server-side).
- background work at steady load: 10 submits/s for 150 s across two Redis snapshots and a
  Postgres checkpoint gave max 15 ms.
It also did not appear in 3 back-to-back runs of 200 (658 – 745 req/s, max 242 ms;
throwaway queue, `scripts/bench-submit.sh`). So it needs bursts of more than 200 in a
row; the 1.0 – 1.4 s extra wait looks like a TCP retransmission timeout on the
connections the client opens, but the cause is unconfirmed. Next step (Phase 5): per-hop
timing (Nginx `$upstream_connect_time`, API request spans) on a stalling run.

*Phase 5 follow-up (2026-12-13): not reproduced; closed.* Closed at `/finish-phase 5`:
the per-hop timing below stays in place (`TIMING=1`), so a future stalling run can be
explained from its own data. The Phase 3 numbers above are unaffected; the stalls cost
throughput only in back-to-back bursts of 500, never correctness. Per-hop timing was added
(`TIMING=1 scripts/bench-submit.sh`): Nginx logs `$request_time`,
`$upstream_connect_time` and `$upstream_header_time` for requests flagged
`X-Debug-Timing: 1`, `load_test.py` writes each request's start and answer time
(`JUDGE_TIMING_CSV`), `scripts/analyze-timing.py` joins the two on the Idempotency-Key,
and the host's TCP retransmission and drop counters are diffed per run. Same setup as the
stalling runs (Nginx + 3 APIs, limiter on, 500 at once, runs 2 s apart, throwaway queue,
1,500 rows closed with `mark_failed`), now with tracing on:

| Run | req/s | client p50 / p95 / max | Time per request after it gets a slot, ms (p50 / p95 / max) |
|---|---|---|---|
| 1 | 661 | 454 / 638 / 660 ms | total 223/351/378 = before Nginx 119/164/174 + in Nginx 30/171/203 (API first byte 18/164/196, connect ≤ 1) + back 52/73/78 |
| 2 | 734 | 422 / 587 / 611 ms | total 226/279/295 = 114/163/175 + 27/106/131 + 61/82/90 |
| 3 | 752 | 378 / 568 / 593 ms | total 206/281/298 = 115/156/159 + 23/110/129 + 49/73/81 |

No run stalled (0 requests over 500 ms), and the host counted no SYN retransmissions,
retransmitted segments, TCP timeouts or listen drops during the runs. So the stall is
still unexplained, and 0 of 3 runs is too few to call it gone (it was 3 of 9 and 5 of 6
before). What the clean runs do show: with 200 in flight, about half of each request is
spent before Nginx even sees it (~115 ms: the CPU-bound Python client opening the
connection and sending), and Nginx + API take ~25 ms at p50. The client, not the server,
stays the larger cost. If a stall comes back, `TIMING=1` shows which hop it lands in.

**Cleanup.** These runs first went to the real queue with the workers stopped and left
28,285 unjudged submissions; they were removed from the queue and closed with
`mark_failed` ("benchmark submission, not judged"), and `npm run verify -- --since
2026-12-12T13:17:40Z` passes (604 `DONE`, 28,285 `FAILED`). Submit-only benchmarks now
go through `scripts/bench-submit.sh`: a throwaway `bench-*` queue no worker reads,
workers and reconciler stopped, cleanup on exit.

### Nginx re-resolution: `upstream … resolve` vs. a variable in `proxy_pass`

Three trials of each disruption, 9 health checks every 0.5 s (no submissions):

| Disruption | `upstream { server api:3000 resolve; }` | `set $api_backend …; proxy_pass $api_backend;` |
|---|---|---|
| `--force-recreate` all 3 APIs | all new replicas after 9.5 / 9.6 / 9.5 s, 0 errors | **3.9 / 3.9 / 4.0 s**, 0 errors |
| remove all APIs, 7 s with none, create 3 | 16.5 / 17.1 / 17.1 s; 81, 81, 81 non-200 | **11.1 / 11.1 / 11.7 s; 27, 27, 27** |

Spread with the variable form: 200 / 198 / 202 over 600 requests; a 4th replica got its
share at once. Killing one of 3 APIs during 150 submits: 150 × `202`, slowest request
0.5 s (one connect timeout). The variable form is in use; it gives up keepalive to the
replicas, a candidate for part of the 5 – 10% submit-path cost measured above.

### Concurrency guard

Workers now refuse to start beyond one sandbox per physical core (`src/worker/capacity.ts`,
`ARCHITECTURE.md` §3.6). On this laptop (8 physical cores): 2 × 4 or 4 × 2 sandboxes start;
scaling to 3 × 4 leaves the first 2 running and the 3rd refusing (also after restarting
one of the first two); 1 × 10 refuses. The scaling runs above used 10 per worker, so
repeating them needs `ALLOW_CPU_OVERSUBSCRIPTION=1`.

### Rate limiting and backpressure

| Test | Result |
|---|---|
| 20 submits from one user (`scripts/rate-limit-burst.sh`), 3 APIs | **3 × `202`, 17 × `429`**: exactly the bucket size (burst 3); requests landed on **all 3 replicas** (1 accepted on each, 5 – 6 rejected on each). 0.23 s for all 20 |
| Limiter overhead per submit (`npm run bench:ratelimit -- -n 5000`, host → Redis on loopback, 2 runs) | one bucket (`EVALSHA`): p50 **0.05 ms**, p95 0.21 ms; whole middleware (cached depth + IP + user bucket): p50 **0.10 ms**, p95 0.35 ms, p99 0.54 ms |
| Backpressure: `QUEUE_MAX_WAITING=100`, 1 worker, 20 submits/s for 60 s (`load_test.py --rate 20 --duration 60`) | **297 × `202`, 903 × `503`**, 0 errors. Waiting count (sampled every 1 s) reached 100 after ~5 s and then **stayed between 98 and 115** for the rest of the minute instead of growing to ~1000. All 297 accepted judged, `verify` pass |

The 15% overshoot (115 vs 100) comes from the depth cache: each of the 3 replicas reads
the waiting count at most once per second, so up to a second of submits gets in on a stale
count. A smaller `QUEUE_DEPTH_CACHE_MS` trades Redis calls for a tighter bound.

Nginx: killing one of the 3 API replicas during 150 sequential submits gave **150 × `202`**
(the dead replica's requests were resent to the others). Recreating all 3 replicas
(`--force-recreate`) switched traffic to the new ones in < 1 s with no failed requests.

## Phase 4 — Events

Measured 2026-12-12 on the same laptop: 3 API replicas behind Nginx, 2 workers ×
`WORKER_CONCURRENCY=4`, `RATE_LIMIT_IP_PER_MIN` / `RATE_LIMIT_IP_BURST` = 100000 (one-IP
load test). Pipeline: `commit_result` → `event_outbox` → Debezium 3.7.1 (Kafka Connect
4.3.2, one worker) → Kafka 4.3.2 (one broker, 6 partitions) → `leaderboard` and
`analytics` consumer groups (kafkajs 2.2.4). Load: `load_test.py --rate R --duration D`, the
usual solution mix (about half accepted). One run per row.

| Metric | Value |
|---|---|
| Commit-to-Kafka lag (Debezium), p50 / p95 | **512 / 842 ms** (p99 901, max 924; n=120) |
| Commit-to-leaderboard latency, p95 | **847 ms** (p50 541, max 926; n=97) |
| Kafka stopped 2 min: events lost / catch-up time | **0 lost** / **≤ 9 s** after Kafka started (final run, 200 submissions; 5 min 3 s before the rebalance fix, see below) |
| Kafka Connect killed: events lost / duplicate events absorbed | **0 lost** / **7 duplicates** absorbed (final run; 9 in the first); both consumers drained 25.4 s after the kill (15 s of it deliberately down) |

**Latency** (`scripts/bench-events.ts`, 120 submissions at 2/s). Both times run from
`judgedAt` (`now()` in the `commit_result` transaction) to the Kafka broker's append time
and to the leaderboard's pub/sub notice after its `ZADD`. Nearly all of it is Debezium's
batching. Kafka to leaderboard adds only a few ms (p95 842 → 847 ms). Leaderboard n is
97 of 120 because zero-score verdicts never rank. A first attempt sent 200 at 2/s with
the default per-IP limit (30/min): 121 got `429` and only 79 were judged (p50 492 / p95
898 ms, consistent with the 120-run).

**Kafka stopped 2 min** (`scripts/chaos/stop-kafka.sh 120`, 200 submissions at 1/s).
Judging never paused: **126 submissions were judged while Kafka was down**, and the
replication slot grew to 1.8 MB holding their WAL. When Kafka came back, **all 174 events
since the stop arrived** (`events-check`: 0 missing), and the leaderboard matched
`submissions` (`rebuild --check`: 0 differences). But they arrived **5 min 3 s** after
Kafka started, not seconds. The Connect worker had lost its group coordinator, revoked its
own connector and task, and rejoined as a new member. Connect then held the work for
`scheduled.rebalance.max.delay.ms` (default 5 min), the grace period for a returning
worker in a multi-worker cluster. With a single worker there's nobody to wait for, so
compose now sets it to 0. Rerun with the fix (8 submissions, all judged while Kafka was
down, so the backlog was small; the time is dominated by Connect rejoining): **all events
consumed 11.8 s after Kafka started**, 0 missing, leaderboard 0 differences.

**Kafka Connect SIGKILLed** (`scripts/chaos/kill-kafka-connect.sh 15`, 200 submissions at
1/s, with the fix). Connector and task `RUNNING` again 21.0 s after the kill (15 s down +
~6 s start), every event consumed at 22.9 s. Debezium replayed **9 events** published after
its last saved WAL position (saved every 10 s); the analytics consumer counted them as
duplicates and the leaderboard's `ZADD GT` made them no-ops. `verify` v3 after the run:
all 4 checks pass (leaderboard vs `submissions`: 519 entries, 0 differences).

**Compared with earlier phases.** Phase 4 adds nothing to the judging path: `commit_result`
already wrote the outbox row in the same transaction since Phase 1, and Debezium reads it
from the WAL afterwards. So judging throughput and time to verdict weren't re-measured
(Phase 3: 282.4 verdicts/min at 2 workers × 10 sandboxes; Phase 0 baseline in its
section). The new numbers are the event path's: under 1 s from commit to leaderboard at
p95, and outages of Kafka or Connect cost lag only, never results. The Kafka-stop run showed
this directly: 126 submissions judged during the 2-minute outage.

**Final runs on the final code** (finish-phase, 2026-12-13, 200 submissions at 1/s each,
`verify --since <start>` after each: all 4 checks pass, 200/200 DONE, 0 claimed twice):

- *Kafka stopped 2 min:* 126 judged while it was down, slot grew to 1.9 MB. The analytics
  consumer had every event 5.9 s after Kafka started. The leaderboard group still showed
  lag 137 at that moment; `rebuild --check` 9 s after the start found 0 differences, so the
  leaderboard caught up within 9 s. (The script then counted only the analytics group; it
  now also waits for both groups' lag to reach 0, checked every ~3 s.) 200/200 events
  delivered; 4 duplicates absorbed, events Connect sent again after reconnecting.
- *Kafka Connect SIGKILLed* (15 s down): `RUNNING` again 21.0 s after the kill, both
  consumer groups drained at 25.4 s, 7 duplicates absorbed, 0 lost, leaderboard 0
  differences.

Before any load: `snapshot.mode=initial` published the 5903 outbox events already in
Postgres from Phases 1–3; both consumer groups reached lag 0 and the leaderboard matched
`submissions` (515 entries) without a rebuild.

## Phase 5 — Full demo run

`npm run demo` (`scripts/chaos/run-all.sh`) on 2026-12-13: Steps 1–7 of `DEMO.md` under a
steady 2 submits/s for 330 s, then `verify`. Stack: Nginx, 3 APIs, 4 workers × 2
sandboxes (8 physical cores), demo timings from `.env.demo` (lease 30 s, container
timeout 10 s, reconciler every 5 s). Data kept from earlier phases; `verify --since`
checks only this run. Log: `tmp/rehearsal-2.log` (not committed).

| Metric | Value |
|---|---|
| Whole rehearsal (Parts C + D) | **407 s (6.8 min)**, target ≤ 8 min |
| Submissions in the run | **663** (660 load + 3 from Step 7), all judged, `verify` **PASS** |
| Lost / mismatched scores | **0 / 0**; 0 wrong event counts; leaderboard 0 differences in 653 entries |
| Retried or taken over / duplicate results | 2 (max 2 claims) / **0** |
| Time to verdict (Postgres `created_at` → `DONE`, through all the chaos) | p50 **3.8 s**, p95 **66.8 s**, p99 74.9 s, max 77.0 s |
| Step 2: 4 → 1 worker for 40 s | backlog 0 → 55 waiting; back to 4 workers, drained in ~20 s |
| Step 3: worker SIGKILLed mid-judge (demo lease 30 s) | its submission terminal **38.0 s** after the kill |
| Step 4: worker frozen past its lease | frozen 74.5 s; **1/1** held submissions taken over (`TAKEN_OVER`); after the unpause the zombie's commit was **refused** (`commit_result` false); 1 event each |
| Step 5: Redis primary SIGKILLed | Sentinel promoted a replica in **6.3 s**; 1 of 4 workers wedged (below), restarted by its fetch watchdog, judging again 68 s after the kill |
| Step 6: Kafka stopped 60 s | **64** submissions judged while it was down; consumers **caught up 11.0 s** after Kafka started; slot held 69 kB |
| Step 7: 20 submits from one user | 3 accepted, 17 rejected, over 3 API replicas |
| Trace of one submission (Jaeger, checked in 5.2 on the same code) | one trace, 23 spans: api → worker (claim, sandbox, commit) → Debezium hop (reconstructed) → leaderboard + analytics |

**Verdicts are reproducible through the chaos:** the load test sends the same 660
programs in the same order each run, and all **659/659** programs present in both
rehearsals 1 and 2 got the same verdict and score in both (over four rehearsals: 655/656,
see rehearsal 4) (crash, takeover, failover, Kafka outage
and 4 → 1 → 4 scaling hitting different submissions each time). The verdict mix changes
over the run only because programs 400–659 are the deliberately inefficient ones (TLE on
the large tests 6–7, partial credit); Grafana's verdict panel shows that shift.

The load test's own "time to verdict" (p50 165 s) is not used: in rate mode it starts
polling only after the last submit, so it measures its own polling delay.

Throughput against worker count is the Phase 3 table ("Scaling: 1 → 2 → 4 workers"):
**211.0 → 282.4 → 291.0 / 300.3 verdicts/min**, flattening because the laptop's CPU is
the limit. The demo's 2 submits/s (120/min) is below capacity on purpose, so every step's
recovery is visible on its own.

### Rehearsal 1: what it found (same day, same load)

`verify` passed (662/662, 0 mismatches), but the run took **1,276 s**: Steps 1–7 were done
at 344 s and the drain took 930 s more. After Step 5's Redis failover only one worker
kept judging, at ~10 verdicts/min, while up to 170 jobs waited (`judge_active_jobs` summed
to 1.2 of 8 slots on average). Cause, reproduced outside the stack with 4 bare BullMQ
workers: when the primary fails over while a worker is idle in `BZPOPMIN`, BullMQ's
blocking-command watchdog disconnects that connection during ioredis's Sentinel lookup
of the new primary, and ioredis stays in `reconnecting` for good (BullMQ 6.3.1, ioredis
6.0.0). 80 jobs added afterwards sat in `waiting` for a minute with all 4 blocking
connections `reconnecting`; the same failover with busy workers recovered every time.

Fix: a **fetch watchdog** in each worker (`src/worker/fetchWatchdog.ts`): free slot + jobs
waiting + no job started for `FETCH_STALL_SECONDS` (30 s) → close and exit; Docker
restarts it. In rehearsal 2 it tripped once (worker-4: 26 waiting, 0 active, idle 41 s),
and every other number above is from that run. The forced exit then waited 25 s for a
`close()` that couldn't finish; with no job running it now waits 5 s (not yet measured
in a full run).

Rehearsal 1 also showed two script faults, both fixed: Step 4 paused the worker for 40 s,
shorter than BullMQ's stall detection (job lock 30 s + stall check every 30 s), so no
takeover happened; it now stays paused until the takeover. And `LOG_LEVEL=warn`, set by
the chaos scripts for host tools, leaked into workers recreated by `docker compose up
--scale`, hiding the zombie's info-level "duplicate run" line; compose now reads
`SERVICE_LOG_LEVEL`.

### Rehearsal 3 (same day, 16:53): verify passed with a dead leaderboard consumer

661 submissions, `verify` PASS, but **931 s**. Steps 1–5 behaved: Step 3 recovered in
51.9 s (30 s lease + up to 30 s until BullMQ's stall check; 38 s in rehearsal 2), Step 4
took over 1/1 and refused the zombie's commit, and the Redis failover (6.4 s) wedged
**two** workers; their fetch watchdogs restarted both (now exiting after 5 s instead of
25 s) and every worker was claiming jobs again **52.1 s** after the kill.

The overrun was Step 6. About 30 s after the Redis kill, before Kafka was stopped, the
leaderboard consumer's Redis client died for good: every batch failed with `Connection is
closed`, kafkajs restarted the consumer every ~20 s against the same dead client (2,022
batch errors), and its healthcheck stayed green. Step 6 then waited 575 s for a lag that
never moved (its loop counted 300 iterations of a ~1.5 s command; now 60 s by the clock).
**`verify` still passed**: the 201 events it missed were the deliberately slow programs,
whose scores beat nobody's best, so the board's values were right.

Cause: ioredis's failover detector closes the connector on `+switch-master`; if that
lands during the client's own Sentinel lookup (the old primary just died), the lookup
returns into a closed connector, fails with "Connection is closed", and ioredis sets
`end` without retrying. It didn't reproduce in 24 client-failovers in isolation (6
command clients × 4 failovers, detector on and off); the worker wedge, by contrast,
happened with the detector on and off (4/4 and 3–4/4 workers), so it is a separate
BullMQ problem. The same `end` state reproduces deterministically by closing a client's
connector while it connects (`tests/integration/redisLost.test.ts`).

Fixes:
- `createRedis` exits the process when a client ends without our code closing it
  (ioredis otherwise retries forever, so `end` only follows our `quit()`/`disconnect()`);
  Docker restarts the service.
- `verify` check 5: every consumer group has committed every event (lag 0). Run against
  this rehearsal's data with the dead consumer it reports `✘ … lag leaderboard=201`;
  after the leaderboard was recreated it caught up and all five checks passed.
- Step 4 counts takeovers from Postgres (`attempts > 1`); `increase()` over its window
  had picked up Step 3's takeover and printed "+2.51" for one job.

### Rehearsal 4 (same day, 17:59): the final code, clean

`npm run demo`, same setup. **385 s (6.4 min)**, 661 submissions, all **five** `verify`
checks pass (0 lost, 0 mismatches, 0 wrong event counts, leaderboard 0 differences in 665
entries, consumer lag 0/0), 0 duplicate results.

| Step | Measured |
|---|---|
| Time to verdict (Postgres `created_at` → `DONE`) | p50 **4.2 s**, p95 **47.4 s**, max 63.2 s |
| 2: 4 → 1 → 4 workers | backlog 0 → 54 with 1 worker; drained ~30 s after scaling back |
| 3: worker SIGKILLed | terminal **48.2 s** after the kill (38.0 / 51.9 / 48.2 s in rehearsals 2–4) |
| 4: worker frozen | 64.2 s frozen; 1/1 taken over; zombie commit refused |
| 5: Redis primary killed | promoted in **6.7 s**; 1 worker wedged, restarted by its watchdog; all claiming again **48.5 s** after the kill. No service hit the Redis-client-ended exit this time (that path is covered by `tests/integration/redisLost.test.ts`, not yet by a full run) |
| 6: Kafka stopped 60 s | **82** judged while down; consumers caught up **16.3 s** after Kafka started |
| 7: 20 submits from one user | 3 accepted, 17 rejected over 3 replicas |

**Verdicts across all four rehearsals:** of the 656 programs judged in every run, **655**
got the same verdict and score each time. Program 19 got TLE on test 7 (1.5 s CPU limit,
score 5.3) in rehearsals 1–2 and ACCEPTED (15.59) in 3–4, each judged in under 6 s: a
solution right at the limit, where the core it lands on decides (Phase 1, "CPU time and
hardware"). Rehearsal 2's "659/659" compared only two runs.

### Against earlier phases (`/finish-phase 5`, 2026-12-13)

Phase 5 added instrumentation and demo tooling, not a new judging path, and its exit runs
are the demo (a constant 2 submits/s with chaos), which isn't comparable with the
500-at-once bursts of Phases 0–3. Judging throughput was **not re-measured** with the
metrics and tracing on (decided at `/finish-phase 5`: no new runs).

| | Phase 0 baseline | Phase 3 (last throughput run) | Phase 5 |
|---|---|---|---|
| Judging throughput, 500 at once | 232.2 verdicts/min (1 worker × 10) | 211.0 (1 × 10); 291.0 / 300.3 (4 × 10) | not re-measured |
| Time to verdict | p50 / p95 67.9 / 116.6 s (500-burst backlog) | 53.3 / 95.6 s (4 × 10) | demo at 2/s through all chaos: p50 / p95 **4.2 / 47.4 s** (rehearsal 4) |
| Submit path, Nginx + 3 APIs, limiter on | 125.5 req/s (client-bound, single API) | 556 – 745 req/s (200 at once) | **661 / 734 / 752 req/s** (500 at once, tracing on; burst-stall bench) |
| Errors / lost / mismatched | 0 / 0 / 0 | 0 / 0 / 0 | **0 / 0 / 0**, 0 duplicate results, consumer lag 0 |

The submit path with OpenTelemetry and Prometheus on every request is in the same range
as Phase 3's without them (different burst sizes, so not a precise overhead figure).

Exit-criteria check at `/finish-phase 5`: no code changed after rehearsal 4 (`git diff
ef1dd0c HEAD` touches only docs); `verify --since` its start re-run: all five checks
PASS (661 rehearsal rows + 10 created later by the test suite); Jaeger held 300 of its
submit traces, **281** crossing api → worker → Debezium hop → leaderboard + analytics
(the rest were in flight across the worker kill, the Redis failover or the Kafka stop);
`npm test` 180/180, typecheck clean.

## Phase 6 — Kubernetes: deploying new workers mid-load (2026-12-13)

**Setup.** Workers on a local single-node k3d cluster (k3s v1.35.5, `k8s/worker.yaml`,
`scripts/k8s-up.sh`), 4 pods × `WORKER_CONCURRENCY` 2 = the laptop's 8 physical cores;
everything else in Compose (3 APIs, per-IP limit raised as in every load run since
Phase 3). Each run is `scripts/bench-rollout.sh`: `load_test.py --rate 2 --duration 100`
(200 judged submissions, ~77% of the 158 verdicts/min that 4 × 2 judged in Phase 3), and
at +30 s a deploy. The load sends the same submissions in the same order every run, so
runs compare like for like. Its slow cases (time limits, ~30 s each) fill all 8 sandboxes
about 10 s after the deploy, which stalls commits for ~10 s **in the baseline too**.
Times to verdict below are from the database (submit → commit); `load_test.py`'s own
figure (p50 ~50 s) includes its polling delay.

| 3 runs each, deploy at +30 s | Deploy took | Longest gap between commits | Commits in the 30 s after | p50 / p95 / max time to verdict | Last verdict | Lost / retried | `verify` |
|---|---|---|---|---|---|---|---|
| No deploy (baseline) | — | 10.6 / 10.6 / 10.7 s | 20 / 20 / 20 | 4.6–4.9 / 23.1 / 38.2–38.3 s | +101.5 s | 0 / 0 | pass ×3 |
| Kubernetes rolling update | 44–53 s | 10.7 / 10.7 / **16.7** s | 20 / 20 / 19 | 5.4–6.9 / 23.0–25.1 / 38.2–**48.2** s | +101.5 s | 0 / 0 | pass ×3 |
| Compose `up --force-recreate` | 2 s | 10.6 / 10.7 / 10.6 s | 20 / 20 / 20 | 4.7–5.0 / 23.1 / 38.2–38.4 s | +101.5 s | 0 / 0 | pass ×3 |

**What it shows.** Both ways of deploying lose nothing. At +30 s the jobs in flight are
short (under 1 s), so Compose stops all 4 workers, restarts them in 2 s and nothing is
measurably affected. The rolling update was slightly *worse*: it runs at 6 of 8 sandboxes
for ~50 s, because each new pod waits for the one it replaces to drain, and that stretch
overlaps the slow cases. **Kubernetes isn't faster here.** What it adds is a one-command
declarative rollout that drains each worker and, with the capacity check's Kubernetes
mode, never runs more sandboxes than cores: in one rollout the 4 new pods waited 15 polls
(~30 s) in total for drains, and each started as "worker 4 of 4".

Not measured (decided to skip): a deploy while long jobs are running, where Compose would
stop taking new jobs on all workers until the slowest one finishes (up to ~30 s) and a
rolling update would keep 3 of 4 taking jobs. That's a hypothesis, not a result.

### The hotfix rehearsal: v1 → v2 mid-load

v1 = the worker before the version-skew fix (`e1e0a8c`), v2 = with it (`f003046`).
`DEPLOY_VERSION=v2 scripts/bench-rollout.sh k8s`, same load:

| | Result |
|---|---|
| Submissions | **200/200 DONE, 0 lost, 0 retried, `verify` pass** (all five checks) |
| Judged by | v1: 76 (last commit 14:22:04), v2: 124 (first 14:21:31): both versions judged side by side for 33 s |
| Rollout | 42 s; one pod at a time: v1 `Terminating` → `Completed` (drained, clean exit) while its v2 replacement sat `Running 0/1` (waiting for cores), then `1/1` |
| Effect | longest gap 10.6 s, 20 commits in the 30 s after, p50 / p95 4.7 / 23.2 s: within the baseline's range |

**The fix itself** (`tests/integration/versionSkew.test.ts`, a row and job for a problem
the API knows but the worker doesn't, as a newer API would write): on **v1** the worker
committed `DONE / RUNTIME_ERROR / Unknown problemId` in **238 ms**, a permanent wrong
verdict; on **v2** the job is retried (`VersionSkew`, lease released, row left
unjudged). Worker integration tests on v2: 24/24 (judge, sandbox, version skew).

**Gap found (closed afterwards):** Prometheus found targets through Docker only, and pod
addresses (10.42.x) aren't reachable from the Compose network, so during these runs the
pod workers' metrics didn't reach Grafana; the evidence above is the database, the logs
(`"version":"v2"` on every line) and `kubectl get pods -L version`. Prometheus now
scrapes the pods through the API server (`k8s/prometheus.yaml`), and the dashboard has a
Kubernetes row: jobs/sec by worker version, and pods by version against KEDA's target.

### KEDA: workers scale on queue depth (`k8s/keda.yaml`, `scripts/bench-keda.sh`)

KEDA 2.21.1, Prometheus scaler on the reconciler's `queue_jobs` (waiting + prioritized +
active + delayed), 1 worker per 4 outstanding jobs, 0 to 4 workers (× 2 sandboxes),
polling 5 s, cooldown 60 s, scale-down 1 pod per 15 s after a 30 s window. Every run
starts from **0 workers**; one run each, 200 judged submissions.

| Run | First worker Ready | 4 Ready | Last verdict | Back to 0 | Pods judging | Draining | Lost / retried | `verify` |
|---|---|---|---|---|---|---|---|---|
| Burst, 200 at once | +6 s | +11 s | +89.0 s (134.9 verdicts/min) | +149 s | 4 | 0 s | 0 / 0 | pass |
| Constant 2/s for 100 s | +6 s | +16 s | +101.6 s | +165 s | 4 | 0 s | 0 / 0 | pass |
| Burst, max forced 4 → 2 → 4 at +30 / +60 s | +11 s | +11 s | +93.1 s (128.4 verdicts/min) | +157 s | **6** | **18 s** | **0 / 0** | pass |

- **Scale-up from zero is fast**: a worker is judging 6 s after the first submission, all
  four after 11–16 s. Against Phase 3's 158 verdicts/min with 4 × 2 workers already
  running, the burst ran at 135/min including that start-up.
- **Natural load never removed a busy worker.** In both natural runs the queue stayed
  high (at 2/s: 9 – 51 outstanding until the last seconds), so KEDA held 4 workers and
  removed them only once idle. That's correct, but it doesn't test churn, hence the
  forced run.
- **Forced churn: busy workers drain, nothing is lost.** With the maximum lowered to 2 at
  +30 s, two pods judging slow cases got `SIGTERM` at ~+33 s, kept going for up to ~26 s
  (`Terminating` 1/1) while the other two carried on, and exited cleanly (`Completed`).
  Back to 4 at +60 s: KEDA asked for 4 at +67 s (its 5 s polling), Ready at +70 s. Pods
  holding sandboxes never exceeded 4. 0 retried or taken over: the drain, not the lease,
  covered every job.
- **Fallback** (`fallback.replicas: 4` when the metric is missing) is configured, not
  tested here.

## Phase 6 — Out-of-process measurement: parity check (2026-12-13)

The driver now runs each test in a fresh child process, measured and limited by a trusted parent (`ARCHITECTURE.md` §3.6 rule 4). Opcode counts could change, so every distinct stored program was judged with the old and the new driver: `scripts/judge-corpus.ts run` (sandbox only: no submissions, no queue, 8 at a time), then `compare`.

**Corpus:** 751 distinct `top-k-frequent` programs from `submission_log` (old driver: 442 ACCEPTED, 231 WRONG_ANSWER, 49 RUNTIME_ERROR, 29 TIME_LIMIT_EXCEEDED; an earlier version of this line gave counts that didn't sum to 751).

| | Same verdict | Same score | Same opcode count | Median sandbox run |
|---|---|---|---|---|
| Old driver (in-process) | — | — | — | 2,293 ms |
| First rewrite | 751/751 | 710/751 | 495/751 | 3,027 ms |
| + preloaded modules | 751/751 | 751/751 | 495/751 | 3,130 ms |
| **+ warmed ABC caches (final)** | **751/751** | **751/751** | **502/751** | **3,049 ms** |

**What the first rewrite showed.** Fresh processes per test made every test pay for first-use work that the old driver paid once, on test 1:
- `Counter.most_common` imports `heapq` on its first call: +4,783 opcodes, mostly import machinery (103 programs, 41 scores changed).
- The first `isinstance(a_list, Mapping)` in a process runs `__subclasshook__` and caches the answer: +55 opcodes per test (146 programs).

The child bootstrap now preloads the modules the old driver had loaded (plus `heapq`) and warms the ABC caches for the builtin types, before the contestant's code runs.

**Final differences:** the 249 programs that differ all count *less*, by exactly the one-time cost the old driver charged to their first test (−55 for 142 programs, −4,887 for 42, −4,942 for 65), never per test. Scores are unchanged because the reference is far below those totals.

**Cost:** one Python start per test (7 per submission): +756 ms median per submission (+33%) in sandbox time. Not on the throughput path's limit today (the 8 physical-core cap is), but noted.

**Adversarial tests:** 12 in `tests/integration/sandbox.test.ts` ("out-of-process measurement"), one per attack in the §3.6 table, all passing; all 207 tests pass.

**End to end on the k3d workers** (`scripts/k8s-up.sh v3`, then `scripts/bench-keda.sh 20`): 20/20 judged by 4 v3 pods scaled up from 0 (Ready at +14 s), last verdict at +41.7 s; 18 ACCEPTED, 2 WRONG_ANSWER (the workload's time-limit cases); 0 lost, 0 retried, `verify` PASS.

## Phase 6 — Exit criteria, rerun on the final driver (2026-12-14)

All runs after a reboot (stack restarted with `docker compose start`, k3d cluster recreated
by `scripts/k8s-up.sh v3`), on the out-of-process driver. Workers start at **0**
(KEDA), unlike the 2026-12-13 rollout runs, which started with 4 running.

**Rolling update mid-load** (`DEPLOY_VERSION=v4 scripts/bench-rollout.sh k8s`, 200 at 2/s,
deploy at +30 s; the deploy now also builds the image):

| | 2026-12-13, old driver, 4 workers running (3 runs) | **2026-12-14, final driver, from 0 workers** |
|---|---|---|
| Lost / `verify` | 0 / pass ×3 | **0 / pass** (all five checks) |
| Retried or taken over | 0 | **2** (lease takeovers, see below) |
| Deploy took | 44–53 s | 44 s |
| Longest gap between commits | 10.6–16.7 s | 10.6 s |
| Time to verdict p50 / p95 / max (DB) | 5.4–6.9 / 23.0–25.1 / 38.2–48.2 s | **19.4 / 31.2 / 105.1 s** |
| Last verdict | +101.5 s | +119.3 s (100.2 verdicts/min) |

**KEDA with forced churn** (`SQUEEZE_AT=30 SQUEEZE_FOR=30 scripts/bench-keda.sh 200`):

| | 2026-12-13, old driver | **2026-12-14, final driver** |
|---|---|---|
| 4 workers Ready | +11 s | +4 s |
| Last verdict | +93.1 s (128.4 verdicts/min) | +109.9 s (**108.6** verdicts/min, −15%) |
| Pods judging / seconds draining | 6 / 18 s | 6 / 23 s |
| Lost / retried / `verify` | 0 / 0 / pass | **0 / 0 / pass** |
| Back to 0 | +157 s | +171 s |

**Tests:** `npm test` 209/209 (20 files), after two fixes found by this rerun (below).
**Parity**, regenerated after the reboot cleared the first baseline: 751/751 same verdict
and score; opcode differences unchanged (502 identical; the rest −55 / −4,887 / −4,942, the
one-time costs the old driver charged to test 1).

**What changed against the previous numbers, and why.**
- **Throughput is lower: one Python start per test.** The sandbox takes +33% per submission
  (parity run: median 2.29 → 2.94 s), so 4 × 2 sandboxes now judge ~100–109 verdicts/min
  instead of ~128–158. The rollout's 2/s load (120/min) is now *above* capacity, so a queue
  builds and time to verdict grows (p50 19.4 s). That is the price of the isolation; the
  core cap, not the driver, is still the hard limit.
- **Two lease takeovers in the rollout run.** Two submissions (+14 s and +16 s) were claimed
  by one of the three pods KEDA had just started (+18 s); the rolling update stopped those
  pods at +38–46 s. The claimant neither committed nor exported a span; BullMQ found the
  jobs stalled at +71 s (a v3 pod got `LeaseHeld`), and v4 pods took them over when the
  90 s lease ran out (+113 s) and judged them in 6.3 s and 2.3 s. One result each, `verify`
  passed: the lease path (§4.3) did its job. The pods stopped committing while still
  judging other jobs, and their logs went with them, so **the cause is not established**:
  a follow-up run with pod logs captured is the way to find it.
- **Bugs this rerun caught in the new driver** (both fixed, with tests):
  - The audit hook refused `sys._getframe` with `RuntimeError` and any `__defaults__`
    write, which broke `collections.namedtuple`, `enum`, `typing.NamedTuple` and
    `import socket` (`RUNTIME_ERROR` for a correct program). Now `_getframe` fails with
    `ValueError` (which those callers handle), and only the tracer and the hook are
    protected; the hook is no longer reachable through `import __main__`. The corpus
    hadn't caught it: none of the 751 programs uses them. The no-network integration
    test did, once the k3d workers ran the new driver.
  - `tests/integration/versionSkew.test.ts` waited 30 s for a first attempt; from 0
    workers that takes ~34 s (KEDA start, then the pod's first Redis connections time out
    once before connecting, ready 12 s after the capacity check). Now 90 s.

**Follow-up run for the takeovers** (same day, `DEPLOY_VERSION=v6 scripts/bench-rollout.sh k8s`
from 0 workers, every worker pod's log streamed to a file from its creation, plus
Kubernetes events): **not reproduced**: 200/200, 0 lost, **0 retried or taken over**,
`verify` pass. No pod got `SIGTERM` before its worker was `ready`, and the code registers
the `SIGTERM` handler in the same synchronous pass that creates the BullMQ worker, so a
pod can't claim a job before it has one. The takeovers stay an open item.

What the logs did show: **every DNS lookup inside a pod took 4–12 s.** The laptop had just
joined a network that hands out a search domain, the k3d node passed it into the pods'
`resolv.conf` after the cluster domains, and with `ndots:5` a bare name like `sentinel-1`
is tried there (the router answers only after a timeout) before the bare name. Node
resolves 4 names at a time, so lookups queue in 4 s steps. Effects: every pod spent 12 s
between its capacity check and `ready` (while its metrics port, and so Kubernetes'
readiness, was already up), Redis clients logged `connect ETIMEDOUT`, and the run was slow
(66.5 verdicts/min, p50 84.5 s), so **its timing numbers don't measure the design.** Fix
not applied in this run: `dnsConfig: { options: [{ name: ndots, value: "1" }] }`
in `k8s/worker.yaml`, so bare names resolve first; and readiness should wait for the
worker's `ready`, not just the metrics port. (Fixed afterwards, see the next section;
`ndots: 1` turned out **not** to help dotless names.)

## After Phase 6 — Pod DNS and readiness fix (2026-12-14, branch `fix-k8s-pod-dns`)

**Cause.** The k3d node passes the host's `resolv.conf` search domains into the pods,
after the cluster ones (`search default.svc.cluster.local svc.cluster.local cluster.local
VITCHOSDNS`, `ndots:5`). A dotless name (`sentinel-1`, `postgres`) is tried with each
search domain before the bare name; the network's domain is forwarded to the router, which
answers only after a timeout. Separately, the readiness probe was the metrics port, which
opens before BullMQ has connected to Redis.

**Checked before choosing a fix** (one pod per variant, lookups one at a time, glibc):

| Pod DNS setup | `sentinel-1` / `sentinel-2` / `redis-primary` / `postgres` |
|---|---|
| Default (`ClusterFirst`, inherits the network's search domain) | 4,006 / 4,003 / 4,003 / 4,002 ms |
| `dnsConfig` `ndots: 1` | 4,006 / 4,004 / 4,003 / 4,002 ms: **no effect** (a dotless name has fewer dots than any `ndots` ≥ 1) |
| `dnsConfig` `ndots: 0` | 4 / 1 / 0 / 1 ms, but cluster names like `kubernetes.default` would go upstream first |
| Trailing dot (`sentinel-1.`) | 5 / 1 / 1 / 0 ms, but Sentinel hands out the primary as plain `redis-primary` |
| **`dnsPolicy: None`, cluster search domains only (chosen)** | **3 / 2 / 0 / 1 ms** |

**Fix.** `k8s/worker.yaml`: `dnsPolicy: None` with the cluster DNS (its IP read from the
`kube-dns` service by `scripts/k8s-up.sh`) and the cluster search domains only. Readiness
is `GET /ready` on the metrics port: 200 from BullMQ's `ready` until shutdown starts
(`src/worker/worker.ts`, `src/shared/metrics.ts`, unit-tested).

| | Before | After |
|---|---|---|
| One lookup in a worker pod | 4.0 s | 0–4 ms |
| 5 lookups at once (Node resolves 4 at a time) | 12.0 s | 2 ms |
| Worker pod start: created → capacity check → worker `ready` | +2.8 s → **+14.8 s** | +1.8 s → **+1.9 s** (3 runs) |
| Kubernetes Ready vs. worker `ready` | Ready **11.8 s before** the worker could take jobs | Ready 0.14 / 0.20 / 0.57 s **after** (polled every 0.2 s) |
| Capacity check → `ready`, every pod in a rollout run | 12.0 s, 6–9 `ETIMEDOUT` each | 0.02–0.04 s, 0 `ETIMEDOUT` |

**Rollout rerun** (`DEPLOY_VERSION=v8 scripts/bench-rollout.sh k8s`, 200 at 2/s from 0
workers, deploy at +30 s, pod logs captured):

| | Morning (before the network change) | DNS delay (follow-up run) | **After the fix** |
|---|---|---|---|
| Lost / retried / `verify` | 0 / 2 / pass | 0 / 0 / pass | **0 / 0 / pass** |
| Verdicts/min | 100.2 | 66.5 | **99.8** |
| Time to verdict p50 / p95 / max | 19.4 / 31.2 / 105.1 s | 84.5 / 94.6 / 113.4 s | **23.9 / 38.6 / 52.4 s** |
| Commits in the 30 s after the deploy | 41 | 19 | **56** |
| Last verdict | +119.3 s | +180.4 s | **+120.1 s** |

Throughput is back to the morning's level (the limit is the sandbox cores and the
per-test Python start, `Out-of-process measurement`). The morning's two lease takeovers
remain unexplained and haven't recurred in two runs since (the plan keeps them open).
`npm test` 211/211.

