// HTTP + WebSocket side of the leaderboard service (ARCHITECTURE.md §3.10).
//
//   GET /leaderboard                 the live page (web/leaderboard.html)
//   GET /leaderboard/api/:problemId  top N as JSON
//   WS  /leaderboard/ws?problem=…    snapshot on connect, then a fresh snapshot after
//                                    each change (at most one per push interval)
//   GET /healthz
//   GET /metrics                     Prometheus (service port only; Nginx doesn't route it)
//
// Changes arrive over Redis pub/sub, not from this process's consumer: with several
// replicas each consumer owns only some partitions, so every server must hear about
// every change. Snapshots (top N) rather than diffs: a browser that missed a push is
// correct again at the next one.
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type { Config } from '../shared/config.js';
import { metricsText } from '../shared/metrics.js';
import { createRedis } from '../shared/redis.js';
import { PROBLEM_REGISTRY } from '../problems/index.js';
import { topN } from './store.js';
import type { UpdateMessage } from './consumer.js';
import { getLogger } from '../shared/logger.js';

const log = getLogger('leaderboard');

const PROBLEMS = Object.keys(PROBLEM_REGISTRY);

export type LeaderboardServer = { port: number; close: () => Promise<void> };

export async function startLeaderboardServer(cfg: Config): Promise<LeaderboardServer> {
  const redis = createRedis('command', cfg);
  const subscriber = createRedis('command', cfg);
  const page = path.resolve(cfg.webDir, 'leaderboard.html');

  const snapshot = async (problemId: string) => ({
    type: 'snapshot',
    problemId,
    entries: (await topN(redis, problemId, cfg.leaderboardTopN)).map((e, i) => ({ rank: i + 1, ...e })),
    at: new Date().toISOString(),
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };
    void (async () => {
      try {
        if (url.pathname === '/healthz') return send(200, 'application/json', '{"ok":true}');
        if (url.pathname === '/metrics') {
          const { contentType, body } = await metricsText();
          return send(200, contentType, body);
        }
        if (url.pathname === '/leaderboard' || url.pathname === '/leaderboard/') {
          return send(200, 'text/html; charset=utf-8', await readFile(page, 'utf8'));
        }
        if (url.pathname === '/leaderboard/api/problems') {
          return send(200, 'application/json', JSON.stringify(PROBLEMS));
        }
        const m = /^\/leaderboard\/api\/([\w-]+)$/.exec(url.pathname);
        if (m && PROBLEMS.includes(m[1]!)) {
          return send(200, 'application/json', JSON.stringify(await snapshot(m[1]!)));
        }
        send(404, 'application/json', '{"error":"not found"}');
      } catch (err) {
        send(500, 'application/json', JSON.stringify({ error: (err as Error).message }));
      }
    })();
  });

  // Browsers per problem, and per-problem push throttling.
  const clients = new Map<string, Set<WebSocket>>();
  const lastPush = new Map<string, number>();
  const pending = new Set<string>();

  const push = async (problemId: string) => {
    const sockets = clients.get(problemId);
    if (!sockets || sockets.size === 0) return;
    lastPush.set(problemId, Date.now());
    const body = JSON.stringify(await snapshot(problemId));
    for (const ws of sockets) if (ws.readyState === ws.OPEN) ws.send(body);
  };
  const schedule = (problemId: string) => {
    if (pending.has(problemId)) return;
    const wait = Math.max(0, (lastPush.get(problemId) ?? 0) + cfg.leaderboardPushIntervalMs - Date.now());
    pending.add(problemId);
    setTimeout(() => {
      pending.delete(problemId);
      push(problemId).catch((err: Error) => log.error(`push ${problemId}: ${err.message}`));
    }, wait);
  };

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const problemId = url.searchParams.get('problem') ?? PROBLEMS[0] ?? '';
    if (url.pathname !== '/leaderboard/ws' || !PROBLEMS.includes(problemId)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let set = clients.get(problemId);
      if (!set) clients.set(problemId, (set = new Set()));
      set.add(ws);
      ws.on('close', () => set.delete(ws));
      snapshot(problemId)
        .then((s) => ws.send(JSON.stringify(s)))
        .catch((err: Error) => log.error(`snapshot ${problemId}: ${err.message}`));
    });
  });

  // ioredis re-subscribes by itself after a reconnect or Sentinel failover.
  await subscriber.subscribe(cfg.leaderboardChannel);
  subscriber.on('message', (_channel: string, raw: string) => {
    try {
      const update = JSON.parse(raw) as UpdateMessage;
      for (const p of update.problems) schedule(p);
    } catch {
      // Not ours: ignore.
    }
  });

  await new Promise<void>((resolve) => server.listen(cfg.leaderboardPort, resolve));
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : cfg.leaderboardPort,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      subscriber.disconnect();
      redis.disconnect();
    },
  };
}
