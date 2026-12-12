#!/usr/bin/env bash
# Phase 3 exit check / DEMO.md step 7: N submits from ONE user through Nginx.
# With the default bucket (burst 3) exactly 3 should be accepted (202) whatever the
# number of API replicas, because every replica spends tokens from the same Redis bucket.
#
#   scripts/rate-limit-burst.sh [requests=20] [user_id=random]
set -euo pipefail

n=${1:-20}
user=${2:-$((RANDOM * 32768 + RANDOM + 1000000))}
url=${JUDGE_URL:-http://localhost:8080}

echo "sending $n submits for user $user to $url"
start=$(date +%s.%N)
out=$(for _ in $(seq 1 "$n"); do
  curl -s -o /dev/null -w "%{http_code} %header{x-served-by}\n" \
    -X POST "$url/api/submit" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $(cat /proc/sys/kernel/random/uuid)" \
    -d "{\"user_id\":$user,\"problemId\":\"top-k-frequent\",\"language\":\"python\",\"code\":\"def topKFrequent(nums, k):\\n    return []\"}"
done)
elapsed=$(echo "$(date +%s.%N) - $start" | bc)

echo "status x replica:"
echo "$out" | sort | uniq -c
echo "accepted: $(echo "$out" | grep -c '^202' || true)  rejected: $(echo "$out" | grep -c '^429' || true)  replicas: $(echo "$out" | awk '{print $2}' | sort -u | wc -l)  (${elapsed}s)"
