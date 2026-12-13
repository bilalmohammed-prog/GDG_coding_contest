#!/usr/bin/env bash
# Queue-depth autoscaling under a burst (Phase 6, k8s/keda.yaml, docs/benchmarks.md).
# Starts from 0 workers, sends N judged submissions at once (default 200), and samples
# every second until the workers are back at 0: desired replicas, Ready pods, draining
# (Terminating) pods, and the queue depth KEDA scales on. Then `verify` over the run.
#
#   scripts/bench-keda.sh [n=200]          all at once (burst)
#   scripts/bench-keda.sh 200 2            constant 2/s (for 100 s): the queue rises and
#                                          falls (at 2/s it stayed above 9: no mid-load removal)
#   SQUEEZE_AT=30 SQUEEZE_FOR=30 scripts/bench-keda.sh 200
#                                          forced churn: KEDA's maximum drops to 2 for 30 s
#                                          mid-load, so busy workers are removed (and drain),
#                                          then back to 4, so new ones wait for the drains
#
# Needs the k3d workers with KEDA (scripts/k8s-up.sh) and an empty queue.
set -euo pipefail
cd "$(dirname "$0")/.."

N="${1:-200}"
RATE="${2:-}"
SQUEEZE_AT="${SQUEEZE_AT:-}"
SQUEEZE_FOR="${SQUEEZE_FOR:-30}"
set_max() { kubectl patch scaledobject judge-worker --type merge -p "{\"spec\":{\"maxReplicaCount\":$1}}" >/dev/null; }
# Always put the maximum back, whatever happens.
[[ -n "$SQUEEZE_AT" ]] && trap 'set_max 4' EXIT
export POSTGRES_HOST_PORT="${POSTGRES_HOST_PORT:-5433}" REDIS_HOST_PORT="${REDIS_HOST_PORT:-6380}"
export DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:$POSTGRES_HOST_PORT/judge}"
export REDIS_URL="${REDIS_URL:-redis://localhost:$REDIS_HOST_PORT}"
PROM="${PROM_URL:-http://localhost:9090}"
QUERY='sum(max by (state) (queue_jobs{job="reconciler", state=~"waiting|prioritized|active|delayed"}))'

replicas() { kubectl get deploy judge-worker -o jsonpath='{.spec.replicas}'; }
if [[ "$(replicas)" != "0" ]]; then
  echo "workers are at $(replicas), not 0: wait for KEDA's cooldown first" >&2
  exit 1
fi

OUT="$(mktemp -d)"
START="$(docker compose exec -T postgres psql -U postgres -d judge -At -c \
  "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")"
T0=$(date +%s)
echo "${RATE:+rate $RATE/s, }$N submissions at $START, samples in $OUT/samples.tsv"
if [[ -n "$RATE" ]]; then
  python3 load_test.py --rate "$RATE" --duration "$(python3 -c "print($N / $RATE)")" --quiet >"$OUT/load.txt" 2>&1 &
else
  python3 load_test.py -n "$N" --quiet >"$OUT/load.txt" 2>&1 &
fi
LOAD=$!
# Pod events, to tell a busy drain (Terminating for seconds) from an idle exit.
kubectl get pods -l app=judge-worker -L version -w --output-watch-events >"$OUT/pods.txt" 2>&1 &
WATCH=$!

# t, desired, ready, draining, queue depth
printf 't\tdesired\tready\tdraining\tqueue\n' >"$OUT/samples.tsv"
load_done=0
while :; do
  t=$(( $(date +%s) - T0 ))
  if [[ -n "$SQUEEZE_AT" ]]; then
    if (( t >= SQUEEZE_AT )) && [[ -z "${squeezed:-}" ]]; then squeezed=1; set_max 2; echo "+$t s: max workers 4 -> 2"; fi
    if (( t >= SQUEEZE_AT + SQUEEZE_FOR )) && [[ -z "${released:-}" ]]; then released=1; set_max 4; echo "+$t s: max workers 2 -> 4"; fi
  fi
  pods="$(kubectl get pods -l app=judge-worker --no-headers 2>/dev/null || true)"
  ready=$(grep -c ' 1/1 .*Running' <<<"$pods" || true)
  draining=$(grep -c 'Terminating' <<<"$pods" || true)
  depth=$(curl -s "$PROM/api/v1/query" --data-urlencode "query=$QUERY" | python3 -c \
    'import json,sys; r=json.load(sys.stdin)["data"]["result"]; print(int(float(r[0]["value"][1])) if r else "-")')
  printf '%s\t%s\t%s\t%s\t%s\n' "$t" "$(replicas)" "$ready" "$draining" "$depth" >>"$OUT/samples.tsv"
  if [[ $load_done == 0 ]] && ! kill -0 "$LOAD" 2>/dev/null; then load_done=1; fi
  # Done when the load finished and the workers are back to 0 with nothing left.
  if [[ $load_done == 1 && "$(replicas)" == "0" && -z "$pods" ]]; then break; fi
  if (( t > 900 )); then echo "gave up after 900 s" >&2; break; fi
  sleep 1
done
wait "$LOAD" || echo "load_test exited non-zero (see $OUT/load.txt)"
kill "$WATCH" 2>/dev/null || true

echo "--- load_test"
grep -E "Verdicts|Throughput|Errors|Wall time" "$OUT/load.txt" | head -6
echo "--- scaling (seconds from the burst)"
awk -F'\t' 'NR>1 {
  if (!up && $2>0) { up=1; print "first desired > 0:  +" $1 " s" }
  if (!r1 && $3>=1) { r1=1; print "first worker Ready: +" $1 " s" }
  if (!r4 && $3>=4) { r4=1; print "4 workers Ready:    +" $1 " s" }
  if ($3>maxr) maxr=$3; if ($4>0) drained++; if ($3+$4>maxpods) maxpods=$3+$4
  if (up && !empty && $5=="0") { empty=1; print "queue empty:        +" $1 " s" }
  last=$1 }
  END { print "back to 0 workers:  +" last " s"; print "max Ready " maxr ", max Ready+draining " maxpods ", seconds with a pod draining: " drained+0 }' "$OUT/samples.tsv"
docker compose exec -T postgres psql -U postgres -d judge -At -c "
  SELECT 'judged ' || count(*) FILTER (WHERE status = 'DONE') || '/' || count(*)
    || ', by ' || count(DISTINCT split_part(worker_id, ':', 1)) || ' pods'
    || ', last verdict +' || round(extract(epoch FROM max(updated_at) - timestamptz '$START')::numeric, 1) || ' s'
  FROM submission_log WHERE created_at >= '$START'"
echo "--- verify"
npm run -s verify -- --since "$START" 2>&1 | tail -8
