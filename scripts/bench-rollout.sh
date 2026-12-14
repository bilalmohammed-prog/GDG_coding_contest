#!/usr/bin/env bash
# Deploying new workers mid-load (Phase 6, docs/benchmarks.md). One run: 200 judged
# submissions at a constant 2/s for 100 s; at 30 s, deploy a new worker version.
#
#   scripts/bench-rollout.sh none      k3d workers, no deploy (baseline)
#   scripts/bench-rollout.sh k8s       k3d workers, rolling update (scripts/k8s-up.sh);
#                                      DEPLOY_VERSION=v2 names the version deployed
#   scripts/bench-rollout.sh compose   Compose workers, `up --force-recreate`
#
# Workers must already be up as the mode needs: 4 x WORKER_CONCURRENCY 2 either as
# pods (scripts/k8s-up.sh) or as Compose containers (scale the deployment to 0 first).
# Reports: verdicts, lost submissions, the longest gap between two consecutive commits
# (how long judging stopped), commits in the 30 s after the deploy, time to verdict and
# when the last verdict landed (both from the DB, without load_test's polling delay), and
# `verify`. The load sends the same submissions in the same order every run, so runs
# compare like for like; its slow cases (time limits, ~30 s) fill all 8 sandboxes about
# 10 s after the deploy, which stalls judging in the baseline too.
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:?usage: $0 none|k8s|compose}"
RATE=2
DURATION=100
DEPLOY_AT=30
export POSTGRES_HOST_PORT="${POSTGRES_HOST_PORT:-5433}" REDIS_HOST_PORT="${REDIS_HOST_PORT:-6380}"
export DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:$POSTGRES_HOST_PORT/judge}"
# Without it, verify would read the leaderboard from a native Redis on 6379 (CLAUDE.md gotchas).
export REDIS_URL="${REDIS_URL:-redis://localhost:$REDIS_HOST_PORT}"
psql_q() { docker compose exec -T postgres psql -U postgres -d judge -At -c "$1"; }

OUT="$(mktemp -d)"
START="$(psql_q "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")"
echo "run $MODE: start $START, output in $OUT"

python3 load_test.py --rate "$RATE" --duration "$DURATION" --quiet >"$OUT/load.txt" 2>&1 &
LOAD=$!
sleep "$DEPLOY_AT"
DEPLOY="$(psql_q "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")"
case "$MODE" in
  none) ;;
  k8s) scripts/k8s-up.sh "${DEPLOY_VERSION:-bench-$(date +%s)}" >"$OUT/deploy.txt" 2>&1 ;;
  compose) WORKER_CONCURRENCY=2 docker compose up -d --no-deps --force-recreate --scale worker=4 worker >"$OUT/deploy.txt" 2>&1 ;;
  *) echo "unknown mode $MODE" >&2; kill "$LOAD"; exit 2 ;;
esac
DEPLOY_DONE="$(psql_q "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")"
wait "$LOAD" || echo "load_test exited non-zero (see $OUT/load.txt)"

echo "--- load_test"
grep -E "Throughput|Errors|p50|p95|Wall time|verdicts" "$OUT/load.txt" | head -12
echo "--- deploy: $DEPLOY -> $DEPLOY_DONE"
psql_q "
WITH run AS (SELECT status, updated_at FROM submission_log WHERE created_at >= '$START'),
done AS (SELECT updated_at, updated_at - lag(updated_at) OVER (ORDER BY updated_at) AS gap
         FROM run WHERE status = 'DONE')
SELECT 'rows ' || (SELECT count(*) FROM run)
  || ', DONE ' || (SELECT count(*) FROM run WHERE status = 'DONE')
  || ', not finished ' || (SELECT count(*) FROM run WHERE status IN ('PENDING', 'RUNNING'))
  || ', FAILED ' || (SELECT count(*) FROM run WHERE status = 'FAILED')
  || E'\nlongest gap between commits: ' || round(extract(epoch FROM (SELECT max(gap) FROM done))::numeric, 2) || ' s'
  || E'\ncommits in the 30 s after the deploy: '
  || (SELECT count(*) FROM done WHERE updated_at >= '$DEPLOY' AND updated_at < timestamptz '$DEPLOY' + interval '30 s')
  || E'\ntime to verdict (submit -> commit, from the DB) p50 / p95 / max: '
  || (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM updated_at - created_at))::numeric, 1) || ' / '
          || round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM updated_at - created_at))::numeric, 1) || ' / '
          || round(max(extract(epoch FROM updated_at - created_at))::numeric, 1) || ' s' FROM submission_log WHERE created_at >= '$START' AND status = 'DONE')
  || E'\nlast commit at: +' || round(extract(epoch FROM (SELECT max(updated_at) FROM done) - timestamptz '$START')::numeric, 1) || ' s'"
echo "--- verify"
npm run -s verify -- --since "$START" 2>&1 | tail -12
