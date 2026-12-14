#!/usr/bin/env bash
# Run the judge workers on a local k3d cluster instead of Docker Compose (Phase 6,
# k8s/worker.yaml). The rest of the stack stays in Compose and must already be up.
#
#   scripts/k8s-up.sh [version]   create the cluster if needed, then deploy judge-app as
#                                 judge-app:k8s-<version> (default: the git commit) and
#                                 wait for the rollout. Running it again with a new version
#                                 is a rolling update.
#   scripts/k8s-up.sh --down      delete the cluster (start the Compose workers again
#                                 with `docker compose up -d worker`).
#
# Needs k3d and kubectl. Single node: "this node" in the capacity check is this machine.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=judge
NETWORK=judge-net
JOB_DIR=/tmp/judge-jobs

PROM_DIR=infra/prometheus/k8s
PROM_URL="${PROM_URL:-http://localhost:9090}"
reload_prometheus() { curl -fsS -X POST "$PROM_URL/-/reload" >/dev/null || echo "warning: could not reload Prometheus at $PROM_URL" >&2; }

if [[ "${1:-}" == "--down" ]]; then
  k3d cluster delete "$CLUSTER"
  rm -rf "$PROM_DIR" && reload_prometheus
  exit 0
fi

VERSION="${1:-$(git rev-parse --short HEAD)}"
IMAGE="judge-app:k8s-$VERSION"

if ! k3d cluster list "$CLUSTER" >/dev/null 2>&1; then
  mkdir -p "$JOB_DIR"
  # Attached to the Compose network, so pods resolve postgres, sentinel-1… by name.
  # The Docker socket and job directory pass through at the same paths as on the host:
  # sandboxes are started by the host daemon, which resolves -v paths on the host.
  k3d cluster create "$CLUSTER" --network "$NETWORK" --servers 1 --agents 0 --no-lb \
    --k3s-arg "--disable=traefik@server:0" --k3s-arg "--disable=servicelb@server:0" \
    --k3s-arg "--disable=metrics-server@server:0" \
    -v /var/run/docker.sock:/var/run/docker.sock@server:0 \
    -v "$JOB_DIR:$JOB_DIR@server:0" --wait
fi

# KEDA (queue-depth autoscaling, k8s/keda.yaml), pinned.
KEDA_VERSION=2.21.1
if ! kubectl get crd scaledobjects.keda.sh >/dev/null 2>&1; then
  kubectl apply --server-side -f "https://github.com/kedacore/keda/releases/download/v$KEDA_VERSION/keda-$KEDA_VERSION.yaml"
  kubectl -n keda wait --for=condition=Available deployment --all --timeout=5m
fi

# Compose workers would share the cores without being counted by the pods' check
# (and the other way round): only one set of workers runs at a time.
if [[ -n "$(docker compose ps -q worker 2>/dev/null)" ]]; then
  echo "stopping the Compose workers (one set of workers at a time)"
  docker compose stop worker
fi

# Build from the working tree first: tagging the existing judge-app image would deploy
# whatever was last built under a new version name.
docker compose build worker
docker tag judge-app "$IMAGE"
k3d image import "$IMAGE" -c "$CLUSTER"
# The version goes into the manifest (image tag and pod label, which the worker logs as
# APP_VERSION) as it is applied: a changed version is a rolling update.
# The cluster DNS IP for the pods' dnsConfig (k8s/worker.yaml): read, not assumed.
CLUSTER_DNS=""
for _ in $(seq 1 60); do
  CLUSTER_DNS="$(kubectl -n kube-system get svc kube-dns -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)"
  [[ -n "$CLUSTER_DNS" ]] && break
  sleep 2
done
[[ -n "$CLUSTER_DNS" ]] || { echo "kube-dns service not found" >&2; exit 1; }
sed -e "s#image: judge-app:k8s .*#image: $IMAGE#" -e "s#version: dev }#version: $VERSION }#" \
  -e "s#nameservers: \[CLUSTER_DNS\]#nameservers: [$CLUSTER_DNS]#" k8s/worker.yaml | kubectl apply -f -
kubectl apply -f k8s/keda.yaml

# Prometheus scrapes the pods through the API server (k8s/prometheus.yaml): give it the
# scrape config, the scraper's token and the cluster CA (git-ignored), then reload.
kubectl apply -f k8s/prometheus.yaml
for _ in $(seq 1 30); do
  token="$(kubectl get secret prometheus-scraper-token -o jsonpath='{.data.token}' 2>/dev/null || true)"
  [[ -n "$token" ]] && break
  sleep 1
done
mkdir -p "$PROM_DIR"
base64 -d <<<"$token" >"$PROM_DIR/token"
kubectl get secret prometheus-scraper-token -o jsonpath='{.data.ca\.crt}' | base64 -d >"$PROM_DIR/ca.crt"
cp k8s/prometheus-scrape.yml "$PROM_DIR/workers.yml"
reload_prometheus
kubectl rollout status deployment/judge-worker --timeout=10m
