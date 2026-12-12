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

| Metric | Value | vs. Phase 0 |
|---|---|---|
| Throughput (submissions/min) | | |
| p95 time to verdict | | |
| Cost of the extra `submission_log` insert (p50 / p95) | | |
| `commit_result` transaction time (p50 / p95) | | |
| Duplicate-run test: duplicate results | | |

## Phase 2 — Durability & recovery

| Test | Submissions lost | Recovery time |
|---|---|---|
| `FAULT_SKIP_ENQUEUE=0.1` | | |
| Kill a worker mid-run | | |
| Kill Redis primary (Sentinel failover) | | |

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
