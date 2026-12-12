#!/bin/sh
# Registers (or updates) the judge-outbox connector: PUT /connectors/<name>/config
# creates it the first time and replaces its config afterwards, so this is safe to
# run on every `docker compose up` (compose service `connect-register`).
#
# Env: CONNECT_URL (default http://kafka-connect:8083), CONNECTOR_NAME, CONFIG_FILE.
set -eu
CONNECT_URL="${CONNECT_URL:-http://kafka-connect:8083}"
NAME="${CONNECTOR_NAME:-judge-outbox}"
CONFIG_FILE="${CONFIG_FILE:-/config/judge-outbox.json}"

echo "[register] waiting for Kafka Connect at $CONNECT_URL"
i=0
until curl -fsS "$CONNECT_URL/connectors" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -ge 120 ] && { echo "[register] Kafka Connect not reachable after 120 s"; exit 1; }
  sleep 1
done

code=$(curl -sS -o /tmp/register.out -w '%{http_code}' -X PUT \
  -H 'Content-Type: application/json' --data @"$CONFIG_FILE" \
  "$CONNECT_URL/connectors/$NAME/config")
cat /tmp/register.out; echo
case "$code" in
  200|201) echo "[register] $NAME registered (HTTP $code)" ;;
  *) echo "[register] failed: HTTP $code"; exit 1 ;;
esac
