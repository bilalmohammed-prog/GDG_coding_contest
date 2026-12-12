// End-to-end: submits real Python to the running stack (`docker compose up -d --build`)
// and checks verdicts, scores and the stored best score.
//
// JUDGE_URL (default http://localhost:8080) and DATABASE_URL
// (default postgres://postgres:postgres@localhost:5432/judge) select the stack.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
// The shared pool, so numeric/bigint columns parse to numbers as in the services.
import { db } from '../../src/shared/db.js';

const BASE_URL = (process.env.JUDGE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const PROBLEM = 'top-k-frequent';
const TESTS = 7; // top-k-frequent has 7 test cases
const FULL_SCORE = TESTS + 10; // 1 point per test + all-passed bonus

afterAll(() => db.end());

// Fresh user ids per run so reruns don't see each other's rows.
const newUser = () => randomInt(1_000_000, 2_000_000_000);

type Result = { status: string; verdict: string; score: number; instructions: number; error: string | null };

async function submit(
  code: string,
  userId: number,
  opts: { problemId?: string; key?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const key = opts.key === undefined ? randomUUID() : opts.key;
  if (key !== null) headers['idempotency-key'] = key;
  return fetch(`${BASE_URL}/api/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code, language: 'python', problemId: opts.problemId ?? PROBLEM, user_id: userId }),
  });
}

async function waitForVerdict(submissionId: string): Promise<Result> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const poll = await fetch(`${BASE_URL}/api/submission/${submissionId}`);
    expect(poll.status).toBe(200);
    const body = (await poll.json()) as Result;
    if (body.status === 'DONE') return body;
    if (body.status === 'FAILED') throw new Error(`submission failed: ${body.verdict} ${body.error}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no verdict for ${submissionId} within 90s`);
}

async function judge(code: string, userId = newUser()): Promise<Result> {
  const res = await submit(code, userId);
  expect(res.status).toBe(202);
  const { submissionId } = (await res.json()) as { submissionId: string };
  return waitForVerdict(submissionId);
}

async function storedRow(userId: number) {
  const { rows } = await db.query<{ score: number; instruction_count: number }>(
    'SELECT score, instruction_count FROM submissions WHERE user_id = $1 AND problem_id = $2',
    [userId, PROBLEM],
  );
  return rows[0];
}

const CORRECT_FAST = `
def topKFrequent(nums, k):
    from collections import Counter
    return [x for x, _ in Counter(nums).most_common(k)]
`;

// Correct, but counts in a Python loop: far more traced opcodes on the 100k tests.
const CORRECT_SLOW = `
def topKFrequent(nums, k):
    freq = {}
    for n in nums:
        if n in freq:
            freq[n] = freq[n] + 1
        else:
            freq[n] = 1
    items = list(freq.items())
    items.sort(key=lambda p: p[1], reverse=True)
    return [items[i][0] for i in range(k)]
`;

describe('judge (integration)', () => {
  it('rejects an unknown problem with 400', async () => {
    const res = await submit(CORRECT_FAST, newUser(), { problemId: 'no-such-problem' });
    expect(res.status).toBe(400);
  });

  it('requires an Idempotency-Key', async () => {
    expect((await submit(CORRECT_FAST, newUser(), { key: null })).status).toBe(400);
  });

  it('rejects oversized code (413) before touching storage', async () => {
    const res = await submit('#'.repeat(50_001), newUser());
    expect(res.status).toBe(413);
  });

  it('same Idempotency-Key twice: one submission, judged once', async () => {
    const user = newUser();
    const key = randomUUID();
    const [a, b] = await Promise.all([submit(CORRECT_FAST, user, { key }), submit(CORRECT_FAST, user, { key })]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const idA = ((await a.json()) as { submissionId: string }).submissionId;
    const idB = ((await b.json()) as { submissionId: string }).submissionId;
    expect(idA).toBe(idB);

    await waitForVerdict(idA);
    const late = await submit(CORRECT_FAST, user, { key });
    expect(((await late.json()) as { submissionId: string }).submissionId).toBe(idA);

    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM submission_log WHERE user_id = $1', [user]);
    expect(rows[0]?.n).toBe(1);
    const events = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM event_outbox WHERE payload->>'submissionId' = $1`, [idA]);
    expect(events.rows[0]?.n).toBe(1);
  });

  it('unknown or malformed submission id: 404', async () => {
    expect((await fetch(`${BASE_URL}/api/submission/${randomUUID()}`)).status).toBe(404);
    expect((await fetch(`${BASE_URL}/api/submission/not-a-uuid`)).status).toBe(404);
  });

  it('accepts a correct solution with full score and stores it', async () => {
    const user = newUser();
    const r = await judge(CORRECT_FAST, user);
    expect(r.verdict).toBe('ACCEPTED');
    expect(r.score).toBe(FULL_SCORE);
    expect(r.instructions).toBeGreaterThan(0);

    const row = await storedRow(user);
    expect(row?.score).toBe(FULL_SCORE);
    expect(row?.instruction_count).toBe(r.instructions);
  });

  it('scores a slower correct solution lower, by instruction count', async () => {
    const r = await judge(CORRECT_SLOW);
    expect(r.verdict).toBe('ACCEPTED');
    expect(r.score).toBeGreaterThan(10);
    expect(r.score).toBeLessThan(FULL_SCORE);
  });

  it('keeps the best score when a worse one arrives later', async () => {
    const user = newUser();
    const best = await judge(CORRECT_FAST, user);
    const worse = await judge(CORRECT_SLOW, user);
    expect(worse.score).toBeLessThan(best.score);
    expect((await storedRow(user))?.score).toBe(best.score);
  });

  it('wrong answer on every test: WRONG_ANSWER, score 0, nothing stored', async () => {
    const user = newUser();
    const r = await judge('def topKFrequent(nums, k):\n    return []\n', user);
    expect(r.verdict).toBe('WRONG_ANSWER');
    expect(r.score).toBe(0);
    expect(r.error).toBe('Wrong answer on test case 1');
    expect(await storedRow(user)).toBeUndefined();
  });

  it('exception: RUNTIME_ERROR with the Python error', async () => {
    const r = await judge("def topKFrequent(nums, k):\n    raise ValueError('boom')\n");
    expect(r.verdict).toBe('RUNTIME_ERROR');
    expect(r.error).toContain('ValueError: boom');
  });

  it('syntax error: RUNTIME_ERROR', async () => {
    const r = await judge('def topKFrequent(nums, k)\n    return []\n');
    expect(r.verdict).toBe('RUNTIME_ERROR');
    expect(r.error).toContain('SyntaxError');
  });

  it('infinite loop: TIME_LIMIT_EXCEEDED', async () => {
    const r = await judge('def topKFrequent(nums, k):\n    while True:\n        pass\n');
    expect(r.verdict).toBe('TIME_LIMIT_EXCEEDED');
    expect(r.score).toBe(0);
  });

  it('sandbox has no network', async () => {
    const r = await judge(`
def topKFrequent(nums, k):
    import socket
    socket.create_connection(("1.1.1.1", 53), timeout=2)
    return []
`);
    expect(r.verdict).toBe('RUNTIME_ERROR');
    expect(r.error).toMatch(/OSError|unreachable|gaierror/i);
  });
});
