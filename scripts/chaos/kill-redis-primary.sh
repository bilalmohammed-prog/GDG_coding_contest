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
workers=$(docker compose ps -q worker)
lease=$(container_env "$(echo "$workers" | head -1)" LEASE_SECONDS); lease=${lease:-90}
ctimeout=$(container_env "$(echo "$workers" | head -1)" CONTAINER_TIMEOUT_SECONDS); ctimeout=${ctimeout:-30}
declare -A restarts_before
for w in $workers; do restarts_before[$w]=$(docker inspect -f '{{.RestartCount}}' "$w"); done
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

# Every worker must claim new jobs again. A worker parked in BZPOPMIN during the failover
# can lose its blocking connection for good (BullMQ + ioredis Sentinel); its fetch
# watchdog then restarts it (src/worker/fetchWatchdog.ts, FETCH_STALL_SECONDS).
# Needs a load test running, so there are jobs to take.
pending="$workers"
while [ -n "$pending" ]; do
  still=""
  for w in $pending; do
    # Claimed after the kill: a RUNNING lease that started after it, or a verdict
    # committed later than any job running at the kill could take. (A job started
    # before the kill and finished after says nothing about fetching.)
    n=$(sql "SELECT count(*) FROM submission_log WHERE worker_id LIKE '${w:0:12}:%' AND (
               (status = 'RUNNING' AND lease_until - interval '$lease seconds' > '$started')
            OR (status = 'DONE' AND updated_at > timestamptz '$started' + interval '$((ctimeout + 5)) seconds'))")
    if [ "$n" -eq 0 ]; then still="$still $w"; fi
  done
  pending=$(echo $still)
  [ -z "$pending" ] && break
  if awk -v e="$(since "$t0")" 'BEGIN { exit !(e > 120) }'; then break; fi
  sleep 1
done
restarted=""
for w in $workers; do
  r=$(docker inspect -f '{{.RestartCount}}' "$w")
  if [ "$r" -gt "${restarts_before[$w]}" ]; then
    restarted="$restarted $(docker inspect -f '{{.Name}}' "$w" | sed 's#^/##')"
  fi
done
if [ -n "$restarted" ]; then
  log "fetch watchdog restarted:$restarted (blocking connection wedged by the failover)"
fi
if [ -z "$pending" ]; then
  log "ALL WORKERS JUDGING again $(since "$t0")s after the kill"
else
  log "STUCK: these workers claimed nothing since the kill:$(for w in $pending; do printf ' %s' "$(docker inspect -f '{{.Name}}' "$w" | sed 's#^/##')"; done)"
fi
