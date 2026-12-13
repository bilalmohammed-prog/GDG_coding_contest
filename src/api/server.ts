// HTTP API: validate, save the submission to Postgres, then enqueue it
// (save before enqueue: CLAUDE.md invariant #2). Status reads Postgres, never BullMQ.
import os from 'node:os';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../shared/config.js';
import { db } from '../shared/db.js';
import { createSubmissionQueue, enqueueSubmission } from '../shared/queue.js';
import { apiMetrics, initMetrics, metricsText } from '../shared/metrics.js';
import { getLogger } from '../shared/logger.js';
import { createRedis, describeRedis } from '../shared/redis.js';
import { currentTraceparent } from '../shared/tracing.js';
import { createRateLimiter, loadRateLimitScript } from './rateLimit.js';
import { PROBLEM_REGISTRY } from '../problems/index.js';

initMetrics('api');
const log = getLogger('api');
const metrics = apiMetrics();

export const app = express();
const queue = createSubmissionQueue();
const limiterRedis = createRedis('limiter');
// Best effort: takeToken loads the script itself on NOSCRIPT.
limiterRedis.once('ready', () => {
  loadRateLimitScript(limiterRedis).catch((err: Error) => log.error({ err: err.message }, 'rate-limit SCRIPT LOAD failed'));
});
const rateLimit = createRateLimiter({
  redis: limiterRedis,
  waitingCount: () => queue.getWaitingCount(),
  cfg: config,
  onReject: (layer) => metrics.rejections.inc({ layer }),
});

if (config.faultSkipEnqueue > 0) {
  log.warn({ faultSkipEnqueue: config.faultSkipEnqueue }, 'FAULT INJECTION ON: skipping enqueues (FAULT_SKIP_ENQUEUE). Dev/test only.');
}

// Resolves when the job is added; rejects after ENQUEUE_TIMEOUT_MS. On a timeout the
// add may still land later, which is harmless (jobId dedup).
async function enqueueWithTimeout(submissionId: string, traceparent: string | null): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`enqueue timed out after ${config.enqueueTimeoutMs} ms`)), config.enqueueTimeoutMs);
  });
  try {
    await Promise.race([enqueueSubmission(queue, submissionId, traceparent), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
// Which replica answered, for the load test's per-replica summary and the demo.
const SERVED_BY = os.hostname();
app.set('trust proxy', config.trustProxy);
app.use((req, res, next) => {
  res.set('X-Served-By', SERVED_BY);
  // Per-route request count and latency. The route pattern (not the URL) keeps the
  // label set small: /api/submission/:id, not one series per submission.
  const end = metrics.requestDuration.startTimer();
  res.on('finish', () => {
    const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
    if (route === '/metrics') return;
    end({ method: req.method, route });
    metrics.requests.inc({ method: req.method, route, status: String(res.statusCode) });
  });
  next();
});
app.use(express.json({ limit: '64kb' }));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const SUPPORTED_LANGUAGES = new Set(['python']);

type SubmitBody = { code?: unknown; language?: unknown; problemId?: unknown; user_id?: unknown };

app.post('/api/submit', rateLimit, async (req, res) => {
  const idempotencyKey = req.get('Idempotency-Key');
  if (!idempotencyKey || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return res.status(400).json({ error: `Idempotency-Key header required (1-${MAX_IDEMPOTENCY_KEY_LENGTH} chars)` });
  }

  const { code, language, problemId, user_id: userId } = (req.body ?? {}) as SubmitBody;
  if (typeof code !== 'string' || !code || typeof language !== 'string' || typeof problemId !== 'string') {
    return res.status(400).json({ error: 'Missing code, language, problemId, or user_id' });
  }
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'user_id must be a positive integer' });
  }
  if (code.length > config.maxCodeLength) {
    return res.status(413).json({ error: `Code longer than ${config.maxCodeLength} characters` });
  }
  if (!SUPPORTED_LANGUAGES.has(language)) {
    return res.status(400).json({ error: `Unsupported language: ${language}` });
  }
  if (!PROBLEM_REGISTRY[problemId]) {
    return res.status(400).json({ error: `Unknown problemId: ${problemId}` });
  }

  // 1. Save. A retried request (same user + key) returns the original row. The row
  // keeps this request's trace context, so the worker and the Kafka consumers continue
  // the same trace (migration 0008).
  const traceparent = currentTraceparent();
  let submissionId: string;
  let status: string;
  try {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO submission_log (user_id, problem_id, idempotency_key, code, language, traceparent)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [userId, problemId, idempotencyKey, code, language, traceparent],
    );
    const fresh = inserted.rows[0];
    if (fresh) {
      submissionId = fresh.id;
      status = 'PENDING';
    } else {
      const existing = await db.query<{ id: string; status: string }>(
        'SELECT id, status FROM submission_log WHERE user_id = $1 AND idempotency_key = $2',
        [userId, idempotencyKey],
      );
      const row = existing.rows[0];
      if (!row) throw new Error('idempotent row vanished');
      submissionId = row.id;
      status = row.status;
    }
  } catch (err) {
    log.error({ err: (err as Error).message }, 'could not save submission');
    return res.status(503).json({ error: 'Storage unavailable, retry with the same Idempotency-Key' });
  }

  // 2. Enqueue. Only PENDING rows need a job; a retry of a request whose first
  // enqueue failed re-adds it here (safe: jobId dedup). If Redis is down, slow or
  // failing over, the row is already saved, so still accept: the reconciler
  // enqueues it later (ARCHITECTURE.md §3.9).
  if (status === 'PENDING' && config.faultSkipEnqueue > 0 && Math.random() < config.faultSkipEnqueue) {
    log.warn({ submissionId }, 'FAULT_SKIP_ENQUEUE: not enqueueing');
  } else if (status === 'PENDING') {
    try {
      await enqueueWithTimeout(submissionId, traceparent);
    } catch (err) {
      metrics.enqueueFailures.inc();
      log.error({ submissionId, err: (err as Error).message }, 'enqueue failed (row saved; the reconciler enqueues it)');
    }
  }

  return res.status(202).json({ status: 'QUEUED', submissionId });
});

app.get('/api/submission/:id', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: 'Submission not found' });
  }
  try {
    const { rows } = await db.query<{
      id: string; status: string; verdict: string | null; score: number | null;
      instructions: number | null; error: string | null; attempts: number;
      judgedBy: string | null;
    }>(
      // judgedBy: the last worker to claim it (hostname:pid:random). After a lease
      // takeover that is the new holder, which is fine for a load-spread summary.
      `SELECT id, status, verdict, score, instructions, error, attempts,
              worker_id AS "judgedBy"
         FROM submission_log WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Submission not found' });
    return res.json(row);
  } catch (err) {
    log.error({ err: (err as Error).message }, 'status lookup failed');
    return res.status(503).json({ error: 'Storage unavailable' });
  }
});

app.get('/metrics', async (_req, res) => {
  const { contentType, body } = await metricsText();
  res.type(contentType).send(body);
});

// Liveness probe for the compose healthcheck.
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// Body-parser errors: oversized body -> 413, malformed JSON -> 400.
app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON' });
  next(err);
});

const server = app.listen(config.port, () => {
  log.info({ port: config.port, redis: describeRedis() }, 'listening');
});

async function shutdown(signal: string) {
  log.info({ signal }, 'shutting down');
  server.close();
  await queue.close();
  limiterRedis.disconnect();
  await db.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
