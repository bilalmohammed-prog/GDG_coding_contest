# Shared helpers for the chaos scripts. Source it; don't run it.
# Run the scripts from any directory: they cd to the repo root so `docker compose`
# finds the project. Keep POSTGRES_HOST_PORT/REDIS_HOST_PORT exported as usual.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }
log() { printf '[chaos %s] %s\n' "$(date +%H:%M:%S)" "$*"; }

# psql against the stack's Postgres, unaligned, tuples only.
sql() { docker compose exec -T postgres psql -U postgres -d judge -tAq -c "$1"; }

# Wait until every submission id in the comma-separated, quoted list $1 is DONE or
# FAILED. Prints the elapsed time since $2. Gives up after $3 seconds.
wait_terminal() {
  local ids="$1" t0="$2" timeout="$3" left
  while :; do
    left=$(sql "SELECT count(*) FROM submission_log WHERE id IN ($ids) AND status NOT IN ('DONE', 'FAILED')")
    [ "$left" -eq 0 ] && break
    if awk -v e="$(since "$t0")" -v t="$timeout" 'BEGIN { exit !(e > t) }'; then
      log "TIMEOUT: $left submission(s) still not terminal after ${timeout}s"
      return 1
    fi
    sleep 1
  done
}

# Event pipeline (Phase 4) -----------------------------------------------------------

# WAL the Debezium slot is holding back (Postgres keeps it until Debezium confirms).
slot_lag() {
  sql "SELECT coalesce(pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)), 'no slot')
         FROM pg_replication_slots WHERE slot_name = 'judge_outbox_slot'"
}

# Total lag (messages not yet consumed) of a consumer group on submission.judged.
group_lag() {
  docker compose exec -T kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 \
    --describe --group "$1" 2>/dev/null | awk '$2 == "submission.judged" && $6 ~ /^[0-9]+$/ { s += $6 } END { print s + 0 }'
}

connector_state() {
  curl -fsS "localhost:${CONNECT_HOST_PORT:-8083}/connectors/judge-outbox/status" 2>/dev/null \
    | python3 -c 'import sys, json; d = json.load(sys.stdin); print(d["connector"]["state"], *[t["state"] for t in d["tasks"]])' 2>/dev/null \
    || echo "unreachable"
}

done_since() { sql "SELECT count(*) FROM submission_log WHERE status = 'DONE' AND updated_at >= '$1'"; }

# Host-side tools (verify, events-check) need the stack's Postgres and Redis.
host_env() {
  export DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:${POSTGRES_HOST_PORT:-5432}/judge}"
  export REDIS_URL="${REDIS_URL:-redis://localhost:${REDIS_HOST_PORT:-6379}}"
  export KAFKA_BROKERS="${KAFKA_BROKERS:-localhost:${KAFKA_HOST_PORT:-9094}}"
  # Host tools import service modules that log through pino: warnings and errors only.
  export LOG_LEVEL="${LOG_LEVEL:-warn}"
}

# Demo tooling (Phase 5) ---------------------------------------------------------------

# Instant Prometheus query -> first value (rounded), or 0 when empty / unreachable.
prom() {
  curl -fsS "localhost:${PROMETHEUS_HOST_PORT:-9090}/api/v1/query" --data-urlencode "query=$1" 2>/dev/null \
    | python3 -c 'import sys, json; r = json.load(sys.stdin)["data"]["result"]; print(round(float(r[0]["value"][1]), 2) if r else 0)' 2>/dev/null \
    || echo 0
}

# Instant Prometheus query -> "label=value" lines, one per series.
prom_by() {
  curl -fsS "localhost:${PROMETHEUS_HOST_PORT:-9090}/api/v1/query" --data-urlencode "query=$1" 2>/dev/null \
    | python3 -c '
import sys, json
label = sys.argv[1]
for r in sorted(json.load(sys.stdin)["data"]["result"], key=lambda r: r["metric"].get(label, "")):
    print("%s=%g" % (r["metric"].get(label, "?"), round(float(r["value"][1]), 1)))' "$2" 2>/dev/null || true
}

# The env value a container was started with (e.g. LEASE_SECONDS of a worker).
container_env() {
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sed -n "s/^$2=//p"
}

# BullMQ queue depth as the reconciler reports it: waiting / active / delayed.
queue_depth() {
  printf 'waiting=%s active=%s delayed=%s' \
    "$(prom 'max(queue_jobs{state="waiting"})')" "$(prom 'max(queue_jobs{state="active"})')" "$(prom 'max(queue_jobs{state="delayed"})')"
}
