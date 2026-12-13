// Fetch watchdog: restart a worker whose BullMQ fetch loop is wedged.
//
// Why (found in the Phase 5 demo rehearsal, docs/benchmarks.md): when the Redis
// primary fails over while a worker sits idle in BZPOPMIN, BullMQ's blocking-command
// watchdog disconnects the blocking connection during ioredis's Sentinel lookup of
// the new primary. ioredis then stays in `reconnecting` for good, and the worker
// never fetches another job, although its other connection works. The reproduction
// is in docs/benchmarks.md: 4 idle workers, a failover, then 80 jobs that sat in
// `waiting` for a minute with every blocking connection still `reconnecting`.
//
// The check is about behaviour, not about that one library state: "I have a free
// slot, jobs are waiting, and I have started nothing for FETCH_STALL_SECONDS".
// A healthy worker takes a waiting job within milliseconds. When it trips, the
// worker closes (running jobs finish) and exits; Docker restarts it
// (`restart: unless-stopped`). If close hangs, it exits anyway. A job cut short
// there is recovered like any crash: lease expiry and takeover (ARCHITECTURE.md §4).
//
// If Redis itself is unreachable the waiting count can't be read and the tick is
// skipped: a Redis outage isn't this worker's fault, and restarting won't help.

export type WatchdogVerdict = 'ok' | 'stalled';

export class FetchWatchdog {
  private lastStart: number;
  private conditionSince: number | null = null;
  private active = 0;

  constructor(
    private readonly stallMs: number,
    private readonly concurrency: number,
    now: number = Date.now(),
  ) {
    this.lastStart = now;
  }

  jobStarted(now: number = Date.now()): void {
    this.active++;
    this.lastStart = now;
    this.conditionSince = null;
  }

  jobEnded(): void {
    this.active = Math.max(0, this.active - 1);
  }

  get activeJobs(): number {
    return this.active;
  }

  idleMs(now: number = Date.now()): number {
    return now - this.lastStart;
  }

  // waiting: jobs in the queue's waiting list, or null when Redis can't be read.
  check(waiting: number | null, now: number = Date.now()): WatchdogVerdict {
    if (waiting === null) return 'ok';
    const starved = waiting > 0 && this.active < this.concurrency;
    if (!starved) {
      this.conditionSince = null;
      return 'ok';
    }
    this.conditionSince ??= now;
    const since = Math.max(this.conditionSince, this.lastStart);
    return now - since >= this.stallMs ? 'stalled' : 'ok';
  }
}

export type WatchdogDeps = {
  watchdog: FetchWatchdog;
  intervalMs: number;
  waitingCount: () => Promise<number>;
  onStalled: (details: { waiting: number; active: number; idleMs: number }) => void;
};

// Polls waitingCount() and calls onStalled once when the watchdog trips.
export function startFetchWatchdog(deps: WatchdogDeps): () => void {
  let tripped = false;
  const timer = setInterval(() => {
    void (async () => {
      let waiting: number | null;
      try {
        waiting = await deps.waitingCount();
      } catch {
        waiting = null;
      }
      const now = Date.now();
      if (tripped || deps.watchdog.check(waiting, now) !== 'stalled') return;
      tripped = true;
      clearInterval(timer);
      deps.onStalled({ waiting: waiting ?? 0, active: deps.watchdog.activeJobs, idleMs: deps.watchdog.idleMs(now) });
    })();
  }, deps.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
