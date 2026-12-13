#!/usr/bin/env bash
# DEMO.md Step 2: scale the worker tier and watch the queue.
#
#   scripts/chaos/scale-workers.sh <replicas> [watch_seconds=30]
#
# Touches only the worker service (--no-deps), keeps running workers as they are
# (--no-recreate), then prints the queue depth and per-worker throughput every 10 s.
# Use the same COMPOSE_ENV_FILES as the running stack (e.g. .env.demo), or new workers
# start with other timings. More workers than the node's physical cores allow refuse to
# start (src/worker/capacity.ts): 4 x WORKER_CONCURRENCY=2 on 8 cores.
source "$(dirname "$0")/lib.sh"

n=${1:?usage: scale-workers.sh <replicas> [watch_seconds]}
watch=${2:-30}
before=$(docker compose ps -q worker | wc -l)
log "scaling workers $before -> $n; queue: $(queue_depth)"
docker compose up -d --no-deps --no-recreate --scale "worker=$n" worker 2>&1 | grep -vE 'Running|Waiting' | sed 's/^/           /' || true
log "workers running: $(docker compose ps --format '{{.Name}}' worker | sort | tr '\n' ' ')"

t0=$(now)
while awk -v e="$(since "$t0")" -v w="$watch" 'BEGIN { exit !(e < w) }'; do
  sleep 10
  log "  +$(since "$t0")s queue: $(queue_depth); verdicts/s: $(prom 'sum(rate(judge_jobs_completed_total{outcome="committed"}[30s]))')" \
      "($(prom_by 'sum by (replica) (rate(judge_jobs_completed_total{outcome="committed"}[30s]))' replica | tr '\n' ' '))"
done
