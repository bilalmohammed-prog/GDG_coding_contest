#!/usr/bin/env bash
# Submit-path benchmark (no judging), isolated from the real queue.
#
#   scripts/bench-submit.sh <label> <direct|nginx> <api replicas> <limiter on|off> <n> <runs> [pause_s=3]
#
# Creates runs x n submissions (printed before anything runs). The API is pointed at a
# throwaway queue (bench-<time>) that no worker reads; workers and the reconciler are
# stopped so nothing moves those rows onto the real queue. On exit (also on Ctrl-C) it
# obliterates the bench queue, closes the rows with mark_failed (bench-cleanup.ts), and
# restores the default stack: 3 APIs, RESTORE_WORKERS workers (default 2), reconciler.
#
# limiter on : every layer runs at full cost but never rejects (huge buckets/threshold)
# limiter off: all three layers disabled
# direct     : bypasses Nginx (1 API only, published on 127.0.0.1:8081 by an override)
set -uo pipefail
cd "$(dirname "$0")/.."
label=$1 mode=$2 apis=$3 limiter=$4 n=$5 runs=$6 pause=${7:-3}
export POSTGRES_HOST_PORT=${POSTGRES_HOST_PORT:-5433} REDIS_HOST_PORT=${REDIS_HOST_PORT:-6380}
export DATABASE_URL=${DATABASE_URL:-postgres://postgres:postgres@localhost:${POSTGRES_HOST_PORT}/judge}
export REDIS_URL=${REDIS_URL:-redis://localhost:${REDIS_HOST_PORT}}
[ "$mode" = direct ] && [ "$apis" != 1 ] && { echo "direct mode needs 1 API"; exit 1; }

queue="bench-$(date +%s)"
since=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
echo "[bench] $label: creates $((runs * n)) submissions ($runs x $n) on throwaway queue $queue"

override=$(mktemp --suffix=.yml)
printf 'services:\n  api:\n    ports: ["127.0.0.1:8081:3000"]\n' > "$override"

cleanup() {
  echo "[bench] cleaning up"
  npx tsx scripts/bench-cleanup.ts "$queue" "$since"
  unset API_QUEUE_NAME RATE_LIMIT_USER_PER_MIN RATE_LIMIT_USER_BURST RATE_LIMIT_IP_PER_MIN RATE_LIMIT_IP_BURST QUEUE_MAX_WAITING
  docker compose up -d --scale api=3 --scale worker="${RESTORE_WORKERS:-2}" >/dev/null 2>&1
  docker compose start reconciler >/dev/null 2>&1
  rm -f "$override"
  echo "[bench] restored: 3 APIs, ${RESTORE_WORKERS:-2} workers, reconciler running"
}
trap cleanup EXIT

if [ "$limiter" = on ]; then
  export RATE_LIMIT_USER_PER_MIN=5 RATE_LIMIT_USER_BURST=1000000 RATE_LIMIT_IP_PER_MIN=30 RATE_LIMIT_IP_BURST=1000000 QUEUE_MAX_WAITING=1000000
else
  export RATE_LIMIT_USER_PER_MIN=0 RATE_LIMIT_IP_PER_MIN=0 QUEUE_MAX_WAITING=0
fi
export API_QUEUE_NAME=$queue
files=() url=http://localhost:8080
[ "$mode" = direct ] && { files=(-f docker-compose.yml -f "$override"); url=http://localhost:8081; }

docker compose stop reconciler >/dev/null 2>&1
docker compose "${files[@]}" up -d --scale api="$apis" --scale worker=0 >/dev/null 2>&1
sleep 10

for r in $(seq 1 "$runs"); do
  sleep "$pause"
  out=$(python3 load_test.py --submit-only --quiet -n "$n" --url "$url" 2>&1)
  rps=$(echo "$out" | awk -F: '/API Throughput/{gsub(/[^0-9.]/,"",$2); print $2}')
  lat=$(echo "$out" | sed -n 's/^Submit latency *: //p')
  codes=$(echo "$out" | sed -n 's/^Status codes *: //p')
  tw_server=$(ss -Htan state time-wait "( sport = :${url##*:} )" | wc -l)
  tw_client=$(ss -Htan state time-wait "( dport = :${url##*:} )" | wc -l)
  echo "[bench] $label run$r: $rps req/s | $lat | $codes | TIME_WAIT after: server-side $tw_server, client-side $tw_client"
done
