// Start-up guard: at most one sandbox per physical core on this machine
// (ARCHITECTURE.md §3.6 rule 4, §4.7).
//
// Verdicts use CPU time, which removes queueing effects but not core sharing: two sandboxes
// on one core's hyper-threads measured 2.40 s for a test that takes 1.21 s alone, and with
// 40 sandboxes on this 8-core laptop 7–10 of 500 submissions crossed the time limit that
// they pass with fewer (docs/benchmarks.md, Phases 1 and 3). So the check counts every
// worker's sandboxes on the machine against physical cores, not hardware threads.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import util from 'node:util';

const run = util.promisify(execFile);

// Distinct (physical id, core id) pairs in /proc/cpuinfo = physical cores. Returns null when
// the file has no core ids (some ARM kernels, non-Linux); the caller falls back.
export function physicalCoresFromCpuinfo(cpuinfo: string): number | null {
  const cores = new Set<string>();
  let physical = '0';
  for (const line of cpuinfo.split('\n')) {
    const [rawKey, rawValue] = line.split(':');
    const key = rawKey?.trim();
    const value = rawValue?.trim() ?? '';
    if (key === 'physical id') physical = value;
    if (key === 'core id') cores.add(`${physical}:${value}`);
  }
  return cores.size > 0 ? cores.size : null;
}

export async function detectPhysicalCores(): Promise<{ cores: number; source: string }> {
  try {
    const cores = physicalCoresFromCpuinfo(await readFile('/proc/cpuinfo', 'utf8'));
    if (cores !== null) return { cores, source: '/proc/cpuinfo' };
  } catch {
    // not Linux: fall through
  }
  // Without core ids, hardware threads are the best guess. Set NODE_PHYSICAL_CORES instead.
  return { cores: os.cpus().length, source: 'logical CPUs (no core ids found; set NODE_PHYSICAL_CORES)' };
}

// Worker containers of this compose service on this Docker daemon (running, starting or
// restarting), and this worker's rank among them by compose container number. Ranking
// makes the outcome stable: the lowest-numbered workers always fit, so restarting one of
// them (a crash, a host reboot) never takes the whole tier down; only the workers beyond
// capacity refuse. Outside compose (a worker on the host): 1 worker, rank 1.
export async function countWorkersOnNode(): Promise<{ workers: number; rank: number; source: string }> {
  const self = os.hostname(); // a container's hostname is its short id
  let project: string;
  let service: string;
  try {
    const { stdout } = await run('docker', ['inspect', '--format',
      '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}', self]);
    [project = '', service = ''] = stdout.trim().split('|');
  } catch {
    return { workers: 1, rank: 1, source: 'not a container: counting this process only' };
  }
  if (!project || !service) return { workers: 1, rank: 1, source: 'container without compose labels: counting this one only' };
  const { stdout } = await run('docker', ['ps', '--no-trunc', '--format', '{{.ID}} {{.Label "com.docker.compose.container-number"}}',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', `label=com.docker.compose.service=${service}`,
    // Same-key filters are ORed: every container that is or will soon be running.
    '--filter', 'status=running', '--filter', 'status=created', '--filter', 'status=restarting']);
  const containers = stdout.split('\n').filter((l) => l.trim() !== '').map((line) => {
    const [id = '', number = '0'] = line.trim().split(' ');
    return { id, number: Number(number) };
  });
  containers.sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  const index = containers.findIndex((c) => c.id.startsWith(self));
  const workers = Math.max(1, containers.length);
  return {
    workers,
    rank: index === -1 ? workers : index + 1,
    source: `compose ${project}/${service} containers on this Docker host`,
  };
}

export type CapacityCheck = { ok: boolean; sandboxes: number; message: string };

// `rank`: this worker's position (1-based) among the workers on the machine. It may start
// if it and the workers ranked before it fit: rank x concurrency <= cores.
export function checkCapacity(opts: { workers: number; rank: number; concurrency: number; cores: number; allowOversubscription: boolean }): CapacityCheck {
  const sandboxes = opts.rank * opts.concurrency;
  const summary = `worker ${opts.rank} of ${opts.workers}: ${opts.rank} x WORKER_CONCURRENCY ${opts.concurrency} = ${sandboxes} sandboxes on ${opts.cores} physical cores`;
  if (sandboxes <= opts.cores) return { ok: true, sandboxes, message: summary };
  const fit = Math.floor(opts.cores / opts.concurrency);
  const advice = `${fit} worker(s) fit at this concurrency; for ${opts.workers}, lower WORKER_CONCURRENCY to ${Math.max(1, Math.floor(opts.cores / opts.workers))}`;
  if (opts.allowOversubscription) {
    return { ok: true, sandboxes, message: `${summary}: OVERSUBSCRIBED (ALLOW_CPU_OVERSUBSCRIPTION=1). CPU time inflates on shared cores, so verdicts near the time limit can change. Benchmarks only. ${advice}.` };
  }
  return { ok: false, sandboxes, message: `${summary}: more sandboxes than physical cores, so verdicts near the time limit would depend on load. ${advice}, or set ALLOW_CPU_OVERSUBSCRIPTION=1 for a benchmark.` };
}

// ---------------------------------------------------------------------------
// Kubernetes (Phase 6): the same rule, counting worker pods on this node.
//
// A pod being deleted (rolling update, scale-down) keeps judging its running jobs until
// they finish (graceful shutdown), but Kubernetes starts its replacement at once. So a
// draining pod still holds sandboxes and must be counted, and ranked first: it was there
// before. Its replacement then ranks last and waits for the drain (waitForCapacity)
// instead of oversubscribing the cores. Single-node cluster: this node = this machine.

export type WorkerPod = {
  name: string;
  createdAt: string; // RFC 3339, sorts as text
  terminating: boolean; // deletionTimestamp set: draining
  phase: string; // Pending, Running, Succeeded, Failed, Unknown
};

export type PodRank = { workers: number; rank: number; draining: number };

// Pods that hold or will hold sandboxes: every pod not yet finished. Draining pods
// first, then by creation time (name breaks ties), so the oldest pods always fit.
export function rankWorkerPods(pods: readonly WorkerPod[], self: string): PodRank {
  const live = pods.filter((p) => p.phase !== 'Succeeded' && p.phase !== 'Failed');
  live.sort((a, b) =>
    Number(b.terminating) - Number(a.terminating) || a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
  const index = live.findIndex((p) => p.name === self);
  const workers = Math.max(1, live.length);
  return {
    workers,
    // Not listed yet (the API can lag a new pod): count it last.
    rank: index === -1 ? workers + 1 : index + 1,
    draining: live.filter((p) => p.terminating && p.name !== self).length,
  };
}

type PodList = {
  items: { metadata: { name: string; creationTimestamp: string; deletionTimestamp?: string }; status?: { phase?: string } }[];
};

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

// GET pods from the API server with the pod's service account (read-only RBAC in
// k8s/worker.yaml). Plain https: one call at start-up doesn't need a client library.
export async function listWorkerPods(opts: { namespace: string; nodeName: string; selector: string }): Promise<WorkerPod[]> {
  const https = await import('node:https');
  const [token, ca] = await Promise.all([readFile(`${SA_DIR}/token`, 'utf8'), readFile(`${SA_DIR}/ca.crt`, 'utf8')]);
  const host = process.env['KUBERNETES_SERVICE_HOST'];
  const port = process.env['KUBERNETES_SERVICE_PORT'] ?? '443';
  if (!host) throw new Error('KUBERNETES_SERVICE_HOST is not set: not running in a pod');
  const query = new URLSearchParams({ labelSelector: opts.selector });
  if (opts.nodeName) query.set('fieldSelector', `spec.nodeName=${opts.nodeName}`);
  const body = await new Promise<string>((resolve, reject) => {
    const req = https.request({
      host, port, ca, method: 'GET', timeout: 10_000,
      path: `/api/v1/namespaces/${encodeURIComponent(opts.namespace)}/pods?${query.toString()}`,
      headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json' },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { data += chunk; });
      res.on('end', () => (res.statusCode === 200 ? resolve(data) : reject(new Error(`pod list: HTTP ${res.statusCode}: ${data.slice(0, 200)}`))));
    });
    req.on('timeout', () => req.destroy(new Error('pod list: timed out')));
    req.on('error', reject);
    req.end();
  });
  return (JSON.parse(body) as PodList).items.map((p) => ({
    name: p.metadata.name,
    createdAt: p.metadata.creationTimestamp,
    terminating: p.metadata.deletionTimestamp !== undefined,
    phase: p.status?.phase ?? 'Pending',
  }));
}

export type WaitDeps = {
  count: () => Promise<PodRank>;
  check: (r: PodRank) => CapacityCheck;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  onWait: (r: PodRank, c: CapacityCheck) => void;
};

// Over capacity because pods are still draining: wait for them, up to `maxWaitMs` (the
// longest drain: a worker force-exits after CONTAINER_TIMEOUT_SECONDS + 15 s). Over
// capacity with nothing draining: no amount of waiting helps, refuse at once.
export async function waitForCapacity(deps: WaitDeps, opts: { maxWaitMs: number; pollMs: number }): Promise<{ rank: PodRank; result: CapacityCheck }> {
  const deadline = deps.now() + opts.maxWaitMs;
  for (;;) {
    const rank = await deps.count();
    const result = deps.check(rank);
    if (result.ok || rank.draining === 0 || deps.now() >= deadline) return { rank, result };
    deps.onWait(rank, result);
    await deps.sleep(opts.pollMs);
  }
}
