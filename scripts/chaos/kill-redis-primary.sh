#!/usr/bin/env bash
# Chaos: SIGKILL the current Redis primary (ARCHITECTURE.md §4.2, "Redis primary
# crashes"). Run it while a load test is going.
#
#   scripts/chaos/kill-redis-primary.sh [restart_after_seconds=15]
#
# Asks Sentinel which node is the primary (it moves after every failover), kills it,
# measures the time until Sentinel promotes a replica (+switch-master), then starts
# the old primary again, which Sentinel turns into a replica of the new one. Jobs lost
# to asynchronous replication are re-queued by the reconciler later (stale PENDING);
# check with `docker compose logs reconciler`, then `npm run verify`.
source "$(dirname "$0")/lib.sh"

restart_after=${1:-15}
timeout=${CHAOS_TIMEOUT_SECONDS:-60}

primary() { docker compose exec -T sentinel-1 redis-cli -p 26379 sentinel get-master-addr-by-name judge-primary | head -1 | tr -d '\r'; }

old=$(primary)
cid=$(docker compose ps -q "$old")
[ -n "$cid" ] || { log "primary '$old' is not a compose service"; exit 1; }

t0=$(now)
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker kill "$cid" >/dev/null
log "KILLED Redis primary $old"

while [ "$(primary)" = "$old" ]; do
  if awk -v e="$(since "$t0")" -v t="$timeout" 'BEGIN { exit !(e > t) }'; then
    log "TIMEOUT: no failover after ${timeout}s"; exit 1
  fi
  sleep 0.2
done
new=$(primary)
log "FAILOVER: $new promoted $(since "$t0")s after the kill"
docker compose logs --since "$started" sentinel-1 sentinel-2 sentinel-3 | grep -E '\+switch-master|\+odown|\+failover-end' | sed 's/^/           /' || true

sleep "$restart_after"
docker start "$cid" >/dev/null
for _ in $(seq 30); do
  role=$(docker compose exec -T "$old" redis-cli info replication 2>/dev/null | grep '^role:' | tr -d '\r' || true)
  [ "$role" = "role:slave" ] && break
  sleep 1
done
log "restarted $old: ${role:-unknown role} (expected role:slave, replica of $new)"
