#!/usr/bin/env bash
# DEMO.md Step 1: work is spread across replicas. Run it while a load test is going.
#
#   scripts/chaos/show-spread.sh [window_seconds=60]
#
# Prints, per container, the submits each API replica answered and the verdicts each
# worker committed in the last window (from Prometheus), and the judgedBy spread of the
# submissions judged in that window (from Postgres), named by container.
source "$(dirname "$0")/lib.sh"

window=${1:-60}
log "last ${window}s, from Prometheus:"
echo "  API replicas (submits answered):"
prom_by "sum by (replica) (increase(api_requests_total{route=\"/api/submit\"}[${window}s]))" replica | sed 's/^/    /'
echo "  workers (verdicts committed):"
prom_by "sum by (replica) (increase(judge_jobs_completed_total{outcome=\"committed\"}[${window}s]))" replica | sed 's/^/    /'

# worker_id is hostname:pid:random; a container's hostname is its short id.
log "judgedBy of the submissions judged in the last ${window}s, from Postgres:"
names=$(docker ps --format '{{.ID}} {{.Names}}')
sql "SELECT split_part(worker_id, ':', 1), count(*) FROM submission_log
      WHERE status = 'DONE' AND updated_at > now() - make_interval(secs => $window) GROUP BY 1 ORDER BY 2 DESC" \
  | while IFS='|' read -r host n; do
      name=$(echo "$names" | awk -v h="$host" '$1 == h { print $2 }')
      printf '    %-18s %s\n' "${name:-$host (gone)}" "$n"
    done
