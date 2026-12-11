# Benchmarks

Measured numbers for each phase of `IMPLEMENTATION_PLAN.md`. Fill one section in as each
phase finishes (`/finish-phase <N>`), and always note the setup, so numbers from different
phases can be compared fairly.

**Default setup** (change it here if it changes):
- Machine: _CPU / cores / RAM_
- Load: `load_test.py`, _N_ submissions, _rate_
- Worker concurrency: _N_ per worker

---

## Phase 0 — Baseline (local, single API + worker)

| Metric | Value |
|---|---|
| Throughput (submissions/min) | |
| p50 time to verdict | |
| p95 time to verdict | |
| Errors / failed submissions | |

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
