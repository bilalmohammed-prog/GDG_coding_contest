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
