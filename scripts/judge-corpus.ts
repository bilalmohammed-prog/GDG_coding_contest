// Parity check for driver changes (Phase 6, out-of-process measurement).
//
// Judges every distinct stored program for a problem straight through the sandbox
// (judgeSubmission): no submission rows, no queue, no commits. Run it before and after a
// driver change, then compare: verdicts and opcode counts should match.
//
//   npx tsx scripts/judge-corpus.ts run <out.jsonl> [concurrency=8] [problem=top-k-frequent]
//   npx tsx scripts/judge-corpus.ts compare <before.jsonl> <after.jsonl>
//
// Needs DATABASE_URL (to read the programs) and Docker; run with no workers judging,
// so the CPU-time verdicts aren't skewed by other load. Concurrency: at most one sandbox
// per physical core.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { getProblem } from '../src/problems/index.js';
import { db } from '../src/shared/db.js';
import { judgeSubmission } from '../src/worker/judge.js';

type Row = { hash: string; status: string; score: number; instructions: number; error: string; ms: number };

async function run(out: string, concurrency: number, problemId: string): Promise<void> {
  const problem = getProblem(problemId);
  const { rows } = await db.query<{ code: string }>(
    `SELECT DISTINCT ON (md5(code)) code FROM submission_log
     WHERE problem_id = $1 AND language = 'python' ORDER BY md5(code)`, [problemId]);
  console.log(`${rows.length} distinct programs, ${concurrency} at a time -> ${out}`);
  const file = fs.createWriteStream(out);
  let next = 0;
  let done = 0;
  const started = Date.now();
  async function lane(): Promise<void> {
    for (;;) {
      const i = next++;
      const row = rows[i];
      if (!row) return;
      const hash = createHash('md5').update(row.code).digest('hex');
      const t = Date.now();
      const r = await judgeSubmission({ submissionId: `corpus-${hash}`, code: row.code, problem });
      const line: Row = { hash, status: r.status, score: r.score, instructions: r.instructions, error: r.error, ms: Date.now() - t };
      file.write(`${JSON.stringify(line)}\n`);
      if (++done % 50 === 0) console.log(`  ${done}/${rows.length} (${Math.round((Date.now() - started) / 1000)} s)`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, lane));
  await new Promise<void>((resolve) => file.end(resolve));
  console.log(`done: ${done} in ${Math.round((Date.now() - started) / 1000)} s`);
}

function load(p: string): Map<string, Row> {
  const m = new Map<string, Row>();
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    if (line.trim()) {
      const r = JSON.parse(line) as Row;
      m.set(r.hash, r);
    }
  }
  return m;
}

function compare(beforePath: string, afterPath: string): void {
  const before = load(beforePath);
  const after = load(afterPath);
  const byStatus = new Map<string, number>();
  let sameVerdict = 0;
  let sameInstr = 0;
  let sameScore = 0;
  const diffs: string[] = [];
  for (const [hash, a] of before) {
    const b = after.get(hash);
    if (!b) { diffs.push(`${hash}: missing after`); continue; }
    if (a.status === b.status) sameVerdict++;
    else byStatus.set(`${a.status} -> ${b.status}`, (byStatus.get(`${a.status} -> ${b.status}`) ?? 0) + 1);
    if (a.instructions === b.instructions) sameInstr++;
    if (a.score === b.score) sameScore++;
    if (a.status !== b.status || a.instructions !== b.instructions || a.score !== b.score) {
      diffs.push(`${hash.slice(0, 8)}: ${a.status} ${a.score} (${a.instructions}) -> ${b.status} ${b.score} (${b.instructions})  ${b.error.slice(0, 90)}`);
    }
  }
  const n = before.size;
  console.log(`programs: ${n}`);
  console.log(`same verdict: ${sameVerdict}/${n}, same opcode count: ${sameInstr}/${n}, same score: ${sameScore}/${n}`);
  for (const [k, v] of byStatus) console.log(`  ${k}: ${v}`);
  const ms = (m: Map<string, Row>) => [...m.values()].map((r) => r.ms).sort((x, y) => x - y);
  const med = (xs: number[]) => xs[Math.floor(xs.length / 2)] ?? 0;
  console.log(`median sandbox run: ${med(ms(before))} ms before, ${med(ms(after))} ms after`);
  for (const d of diffs.slice(0, 40)) console.log(`  ${d}`);
  if (diffs.length > 40) console.log(`  ... ${diffs.length - 40} more`);
}

const [mode, a, b, c] = process.argv.slice(2);
if (mode === 'run' && a) {
  await run(a, Number(b ?? 8), c ?? 'top-k-frequent');
  await db.end();
} else if (mode === 'compare' && a && b) {
  compare(a, b);
  await db.end();
} else {
  console.error('usage: judge-corpus.ts run <out.jsonl> [concurrency] [problem] | compare <before> <after>');
  process.exit(2);
}
