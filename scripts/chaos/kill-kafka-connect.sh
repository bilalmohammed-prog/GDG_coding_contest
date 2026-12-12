#!/usr/bin/env bash
# Chaos: SIGKILL Kafka Connect (Debezium) mid-run (ARCHITECTURE.md §4.4 "Debezium /
# Kafka Connect crashes"; Phase 4 exit criterion).
#
#   scripts/chaos/kill-kafka-connect.sh [restart_after_seconds=15]
#
# Start a load test first. Debezium saves its WAL position every
# OFFSET_FLUSH_INTERVAL_MS (10 s); events published after the last save are sent
# again when it restarts. Reports how many duplicates the analytics consumer absorbed
# (counted once), checks nothing was lost, and that the leaderboard still matches.
source "$(dirname "$0")/lib.sh"
host_env

restart_after=${1:-15}
started=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
dups() { docker compose exec -T redis-primary redis-cli get analytics:duplicates | tr -d '\r' | sed 's/^$/0/'; }

dups_before=$(dups)
log "before: connector=$(connector_state) duplicates absorbed so far=$dups_before"
docker compose kill -s SIGKILL kafka-connect >/dev/null
t_kill=$(now)
log "KILLED Kafka Connect"
sleep "$restart_after"
log "  down ${restart_after}s: judged since kill=$(done_since "$started"), slot holds $(slot_lag)"
docker compose start kafka-connect >/dev/null

for _ in $(seq 180); do
  [ "$(connector_state)" = "RUNNING RUNNING" ] && break
  sleep 1
done
log "RESTARTED: connector=$(connector_state) $(since "$t_kill")s after the kill"

npx tsx scripts/events-check.ts --since "$started" --wait 600
# events-check covers the analytics group; the leaderboard group must also be drained.
for _ in $(seq 300); do
  [ "$(group_lag leaderboard)" = "0" ] && [ "$(group_lag analytics)" = "0" ] && break
  sleep 0.5
done
log "CAUGHT UP $(since "$t_kill")s after the kill; analytics absorbed $(( $(dups) - dups_before )) duplicate event(s) from this restart"
npx tsx src/leaderboard/rebuild.ts --check || true
log "run 'npm run verify' once the load test has finished"
