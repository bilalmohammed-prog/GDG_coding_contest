#!/usr/bin/env bash
# Chaos: SIGKILL a worker container in the middle of judging (ARCHITECTURE.md §4.3,
# "Worker crashes mid-judge"). Run it while a load test is going.
#
#   scripts/chaos/kill-worker.sh [replica=1] [restart_after_seconds=5]
#
# Records the submissions the worker holds a lease on, kills it (no graceful
# shutdown), starts it again after a pause, and measures how long until every one of
# those submissions is terminal. Expected path: BullMQ stall detection re-queues the
# jobs, the next claim sees the dead worker's lease (LeaseHeld -> delayed), and claims
# once the lease expires. Recovery is therefore about LEASE_SECONDS.
source "$(dirname "$0")/lib.sh"

replica=${1:-1}
restart_after=${2:-5}
timeout=${CHAOS_TIMEOUT_SECONDS:-600}

cid=$(docker compose ps -q worker | sed -n "${replica}p")
[ -n "$cid" ] || { log "no worker replica #$replica"; exit 1; }
name=$(docker inspect -f '{{.Name}}' "$cid" | sed 's#^/##')
# worker_id is hostname:pid:random, and a container's hostname is its short id.
host=${cid:0:12}

log "waiting for $name ($host) to hold leases…"
for _ in $(seq 60); do
  held=$(sql "SELECT count(*) FROM submission_log WHERE status = 'RUNNING' AND worker_id LIKE '${host}:%'")
  [ "$held" -gt 0 ] && break
  sleep 1
done
[ "$held" -gt 0 ] || { log "$name holds no leases (is a load test running?)"; exit 1; }

ids=$(sql "SELECT string_agg(quote_literal(id::text), ',') FROM submission_log WHERE status = 'RUNNING' AND worker_id LIKE '${host}:%'")
t0=$(now)
docker kill "$cid" >/dev/null
log "KILLED $name while it held $held lease(s)"

sleep "$restart_after"
docker start "$cid" >/dev/null
log "restarted $name after ${restart_after}s"

wait_terminal "$ids" "$t0" "$timeout"
log "RECOVERED: all $held submission(s) terminal $(since "$t0")s after the kill"
sql "SELECT status, verdict, attempts, count(*) FROM submission_log WHERE id IN ($ids) GROUP BY 1, 2, 3 ORDER BY 4 DESC" \
  | sed 's/^/           status|verdict|attempts|n: /'
