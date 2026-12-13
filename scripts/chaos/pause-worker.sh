#!/usr/bin/env bash
# Chaos / DEMO.md Step 4: the zombie worker. Freeze a worker mid-job past its lease,
# let another worker take its submissions over, then wake it up: its late commits must
# change nothing (commit_result returns false, no second event). Run during a load test.
#
#   scripts/chaos/pause-worker.sh [replica=1] [pause_seconds=LEASE_SECONDS+10]
#
# Expected: while frozen, BullMQ notices the stalled jobs (~30 s), another worker finds
# the frozen worker's live lease (delayed until it expires), then takes over
# (lease_takeovers_total). After the unpause, the zombie finishes and its commits are
# duplicates (commit_duplicates_total, "duplicate run" in its log). Then every held
# submission has exactly one event.
source "$(dirname "$0")/lib.sh"

replica=${1:-1}
timeout=${CHAOS_TIMEOUT_SECONDS:-300}
cid=$(docker compose ps -q worker | sed -n "${replica}p")
[ -n "$cid" ] || { log "no worker replica #$replica"; exit 1; }
name=$(docker inspect -f '{{.Name}}' "$cid" | sed 's#^/##')
host=${cid:0:12}
lease=$(container_env "$cid" LEASE_SECONDS); lease=${lease:-90}
pause_for=${2:-$((lease + 10))}

log "waiting for $name to hold leases…"
for _ in $(seq 60); do
  held=$(sql "SELECT count(*) FROM submission_log WHERE status = 'RUNNING' AND worker_id LIKE '${host}:%'")
  [ "$held" -gt 0 ] && break
  sleep 1
done
[ "$held" -gt 0 ] || { log "$name holds no leases (is a load test running?)"; exit 1; }
ids=$(sql "SELECT string_agg(quote_literal(id::text), ',') FROM submission_log WHERE status = 'RUNNING' AND worker_id LIKE '${host}:%'")
takeovers_before=$(prom 'sum(lease_takeovers_total)')

docker pause "$cid" >/dev/null
t0=$(now)
log "PAUSED $name holding $held lease(s) (lease ${lease}s); frozen for ${pause_for}s"
sleep "$pause_for"
finished=$(sql "SELECT count(*) FROM submission_log WHERE id IN ($ids) AND status = 'DONE' AND split_part(worker_id, ':', 1) <> '$host'")
log "while frozen: $finished of $held were taken over and finished by other workers (lease takeovers +$(awk -v a="$(prom 'sum(lease_takeovers_total)')" -v b="$takeovers_before" 'BEGIN { print a - b }'))"

since_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker unpause "$cid" >/dev/null
log "UNPAUSED $name: it wakes up believing it still owns those jobs"
wait_terminal "$ids" "$t0" "$timeout"
# The zombie's sandboxes kept running (they're separate containers); give it a moment
# to read their output and try to commit.
for _ in $(seq 20); do
  dups=$(docker logs --since "$since_ts" "$cid" 2>&1 | grep -c 'duplicate run' || true)
  [ "$dups" -gt 0 ] && break
  sleep 1
done
log "zombie commits refused (commit_result returned false): $dups"
docker logs --since "$since_ts" "$cid" 2>&1 | grep 'duplicate run' | head -3 | cut -c1-220 | sed 's/^/           /' || true
bad=$(sql "SELECT count(*) FROM (SELECT l.id FROM submission_log l LEFT JOIN event_outbox o ON o.payload->>'submissionId' = l.id::text
            WHERE l.id IN ($ids) GROUP BY l.id HAVING count(o.id) <> 1) t")
log "RESULT: all $held held submissions terminal $(since "$t0")s after the pause; submissions with != 1 event: $bad (expect 0)"
