#!/usr/bin/env bash
# Chaos: stop Kafka for a while during a load run (ARCHITECTURE.md §4.4 "Kafka down";
# Phase 4 exit criterion; DEMO.md step 6).
#
#   scripts/chaos/stop-kafka.sh [down_seconds=120]
#
# Start a load test first (e.g. `python load_test.py --rate 2 --duration 240 --quiet`).
# Shows that judging continues while Kafka is down (DONE count keeps rising) and the
# Debezium slot holds the WAL back, then starts Kafka and measures how long the
# leaderboard and analytics consumers take to catch up (group lag 0, leaderboard ==
# submissions). Catch-up = every event judged since the start has been consumed
# (events-check); then rebuild --check.
source "$(dirname "$0")/lib.sh"
host_env

down=${1:-120}
started=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)

log "before: DONE so far=$(done_since 1970-01-01) slot lag=$(slot_lag) connector=$(connector_state)"
docker compose stop kafka >/dev/null
t_stop=$(now)
log "STOPPED Kafka for ${down}s"

end=$(awk -v t="$t_stop" -v d="$down" 'BEGIN { printf "%.0f", t + d }')
while [ "$(date +%s)" -lt "$end" ]; do
  sleep 20
  log "  Kafka down $(since "$t_stop")s: judged since stop=$(done_since "$started"), slot holds $(slot_lag), connector=$(connector_state)"
done

judged_during=$(done_since "$started")
docker compose start kafka >/dev/null
t_start=$(now)
log "STARTED Kafka; $judged_during submissions were judged while it was down"

# Catch-up: every submission judged since the run started has reached the consumers
# (consumer lag alone reads 0 while Connect hasn't produced the backlog yet).
for _ in $(seq 120); do
  [ "$(connector_state)" = "RUNNING RUNNING" ] && break
  sleep 1
done
log "connector=$(connector_state) $(since "$t_start")s after Kafka started"
npx tsx scripts/events-check.ts --since "$started" --wait 600
# events-check covers the analytics group; the leaderboard group must also be drained.
# Bounded by time: each group_lag call starts a JVM tool in the Kafka container (~1.5 s).
t_lag=$(now)
while :; do
  lb=$(group_lag leaderboard); an=$(group_lag analytics)
  [ "$lb" = "0" ] && [ "$an" = "0" ] && break
  awk -v e="$(since "$t_lag")" 'BEGIN { exit !(e > 60) }' && break
  sleep 0.5
done
if [ "$lb" = "0" ] && [ "$an" = "0" ]; then
  log "CAUGHT UP $(since "$t_start")s after Kafka started; lag leaderboard=0 analytics=0; slot holds $(slot_lag)"
else
  log "STUCK: consumer lag leaderboard=$lb analytics=$an 60s after the events reached analytics; check docker compose logs leaderboard analytics"
fi
npx tsx src/leaderboard/rebuild.ts --check || true
log "run 'npm run verify' once the load test has finished"
