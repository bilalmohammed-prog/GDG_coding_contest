// End-to-end: submits real Python to the running stack (`docker compose up -d --build`)
// and checks verdicts, scores and the stored best score.
//
// JUDGE_URL (default http://localhost:8080) and DATABASE_URL
// (default postgres://postgres:postgres@localhost:5432/judge) select the stack.
import { randomInt } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { config } from '../../src/shared/config.js';

const BASE_URL = (process.env.JUDGE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const PROBLEM = 'top-k-frequent';
const TESTS = 7; // top-k-frequent has 7 test cases
const FULL_SCORE = TESTS + 10; // 1 point per test + all-passed bonus

const db = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
afterAll(() => db.end());

// Fresh user ids per run so reruns don't see each other's rows.
const newUser = () => randomInt(1_000_000, 2_000_000_000);

type Result = { status: string; score: number; instructions: number; error: string };

async function submit(code: string, userId: number, problemId = PROBLEM): Promise<Response> {
  return fetch(`${BASE_URL}/api/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, language: 'python', problemId, user_id: userId }),
  });
}

async function judge(code: string, userId = newUser()): Promise<Result> {
  const res = await submit(code, userId);
  expect(res.status).toBe(200);
  const { submissionId } = (await res.json()) as { submissionId: string };

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const poll = await fetch(`${BASE_URL}/api/submission/${submissionId}`);
    const body = (await poll.json()) as { state: string; result: Result | null; failedReason: string | null };
    if (body.state === 'completed' && body.result) return body.result;
    if (body.state === 'failed') throw new Error(`job failed: ${body.failedReason}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no verdict for ${submissionId} within 90s`);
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
    const res = await submit(CORRECT_FAST, newUser(), 'no-such-problem');
    expect(res.status).toBe(400);
  });

  it('accepts a correct solution with full score and stores it', async () => {
    const user = newUser();
    const r = await judge(CORRECT_FAST, user);
    expect(r.status).toBe('ACCEPTED');
    expect(r.score).toBe(FULL_SCORE);
    expect(r.instructions).toBeGreaterThan(0);

    const row = await storedRow(user);
    expect(row?.score).toBe(FULL_SCORE);
    expect(row?.instruction_count).toBe(r.instructions);
  });

  it('scores a slower correct solution lower, by instruction count', async () => {
    const r = await judge(CORRECT_SLOW);
    expect(r.status).toBe('ACCEPTED');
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
    expect(r.status).toBe('WRONG_ANSWER');
    expect(r.score).toBe(0);
    expect(r.error).toBe('Wrong answer on test case 1');
    expect(await storedRow(user)).toBeUndefined();
  });

  it('exception: RUNTIME_ERROR with the Python error', async () => {
    const r = await judge("def topKFrequent(nums, k):\n    raise ValueError('boom')\n");
    expect(r.status).toBe('RUNTIME_ERROR');
    expect(r.error).toContain('ValueError: boom');
  });

  it('syntax error: RUNTIME_ERROR', async () => {
    const r = await judge('def topKFrequent(nums, k)\n    return []\n');
    expect(r.status).toBe('RUNTIME_ERROR');
    expect(r.error).toContain('SyntaxError');
  });

  it('infinite loop: TIME_LIMIT_EXCEEDED', async () => {
    const r = await judge('def topKFrequent(nums, k):\n    while True:\n        pass\n');
    expect(r.status).toBe('TIME_LIMIT_EXCEEDED');
    expect(r.score).toBe(0);
  });

  it('sandbox has no network', async () => {
    const r = await judge(`
def topKFrequent(nums, k):
    import socket
    socket.create_connection(("1.1.1.1", 53), timeout=2)
    return []
`);
    expect(r.status).toBe('RUNTIME_ERROR');
    expect(r.error).toMatch(/OSError|unreachable|gaierror/i);
  });
});
