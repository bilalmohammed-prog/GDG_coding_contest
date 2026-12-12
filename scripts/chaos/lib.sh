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
