#!/usr/bin/env bash
# Full DEMO.md rehearsal: Part C (Steps 1–7) under a steady load, then Part D (verify).
#
#   export COMPOSE_ENV_FILES=.env,.env.demo   # the stack must run with demo timings (.env.demo alone if no .env)
#   scripts/chaos/run-all.sh                  # or: npm run demo
#
# Env: DEMO_RATE (submits/s, default 2), DEMO_LOAD_SECONDS (default 330),
#      DEMO_KAFKA_DOWN (seconds, default 60). Creates DEMO_RATE x DEMO_LOAD_SECONDS
#      submissions (660 by default) plus 3 from Step 7, all judged.
#
# Each step is one script in this folder, so any step can also be run on its own.
# The whole output is also saved to a log file; the summary at the end picks out each
# step's measured number. Exit code: verify's.
source "$(dirname "$0")/lib.sh"
host_env

rate=${DEMO_RATE:-2}
load_seconds=${DEMO_LOAD_SECONDS:-330}
kafka_down=${DEMO_KAFKA_DOWN:-60}
here=scripts/chaos
# Logs go to tmp/ (git-ignored) in the repo.
mkdir -p tmp
stamp=$(date +%Y%m%d-%H%M%S)
logfile=${DEMO_LOG:-tmp/demo-$stamp.log}
exec > >(tee "$logfile") 2>&1

# --- Pre-flight (DEMO.md Part B) -----------------------------------------------------
worker1=$(docker compose ps -q worker | head -1)
[ -n "$worker1" ] || { log "no workers running"; exit 1; }
lease=$(container_env "$worker1" LEASE_SECONDS)
if [ "${lease:-90}" -gt 30 ] && [ -z "${DEMO_ALLOW_PROD_TIMINGS:-}" ]; then
  log "workers run with LEASE_SECONDS=${lease:-90}: start the stack with demo timings first:"
  envfiles=.env.demo
  [ -f .env ] && envfiles=.env,.env.demo   # keep your own .env, demo values on top
  log "  export COMPOSE_ENV_FILES=$envfiles; docker compose up -d --scale api=3 --scale worker=4"
  log "  (in the same shell as any POSTGRES_HOST_PORT / REDIS_HOST_PORT exports, see LOCAL_SETUP.md)"
  log "(or set DEMO_ALLOW_PROD_TIMINGS=1 to run anyway, with slow recoveries)"
  exit 1
fi
apis=$(docker compose ps -q api | wc -l); workers=$(docker compose ps -q worker | wc -l)
log "stack: $apis API replicas, $workers workers, lease ${lease}s, connector $(connector_state)"
[ "$workers" -eq 4 ] || log "note: DEMO.md expects 4 workers (Step 2 scales 4 -> 1 -> 4)"
curl -fsS "localhost:${API_HOST_PORT:-8080}/healthz" >/dev/null || { log "API not answering through Nginx"; exit 1; }

python=python3
[ -x .venv/bin/python3 ] && python=.venv/bin/python3
started=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
t_run=$(now)
step() { printf '\n'; log "════ $* (t+$(since "$t_run")s) ════"; }
# A failed step is reported and the rehearsal goes on: verify decides at the end.
run() { "$@" || log "STEP FAILED: $* (exit $?)"; }

step "Load: $rate submits/s for ${load_seconds}s ($(awk -v r="$rate" -v d="$load_seconds" 'BEGIN { print r * d }') submissions)"
load_log=tmp/demo-$stamp-load.log
$python load_test.py --rate "$rate" --duration "$load_seconds" --quiet > "$load_log" 2>&1 &
load_pid=$!
trap 'kill $load_pid 2>/dev/null || true' EXIT
log "load test running (pid $load_pid, output in $load_log)"
sleep 30

step "Step 1: work is spread across replicas"
run "$here/show-spread.sh" 30

step "Step 2: horizontal scaling (4 -> 1 -> 4 workers)"
run "$here/scale-workers.sh" 1 40
run "$here/scale-workers.sh" 4 40

step "Step 3: a worker crashes mid-judge"
run "$here/kill-worker.sh" 2 5

step "Step 4: zombie worker (paused past its lease)"
run "$here/pause-worker.sh" 3

step "Step 5: Redis primary fails over"
run "$here/kill-redis-primary.sh" 10

step "Step 6: Kafka down for ${kafka_down}s; judging doesn't care"
run "$here/stop-kafka.sh" "$kafka_down"

step "Step 7: rate limiting holds across replicas"
run scripts/rate-limit-burst.sh 20

step "Drain: wait for the load test and the queue"
wait "$load_pid" || log "load test exited non-zero (see $load_log)"
trap - EXIT
sed -n '/TIME TO VERDICT/,/^Errors/p' "$load_log" | sed 's/^/    /'
for _ in $(seq 300); do
  left=$(sql "SELECT count(*) FROM submission_log WHERE created_at >= '$started' AND status NOT IN ('DONE', 'FAILED')")
  [ "$left" -eq 0 ] && break
  sleep 1
done
log "non-terminal submissions left: $left"

step "Part D: verify"
set +e
npx tsx scripts/verify.ts --since "$started" --wait-leaderboard 60 --wait-consumers 60
verdict=$?
set -e

step "Summary (total $(since "$t_run")s; full log: $logfile)"
grep -hE 'scaling workers|RECOVERED|while frozen|zombie commits|RESULT:|FAILOVER|ALL WORKERS JUDGING|STUCK:|fetch watchdog restarted|judged while it was down|CAUGHT UP|accepted:|STEP FAILED' "$logfile" \
  | grep -v grep | sed 's/^/    /' || true
grep -hE '^(✔|✘|ℹ|PASS|FAIL)' "$logfile" | sed 's/^/    /' || true
exit "$verdict"
