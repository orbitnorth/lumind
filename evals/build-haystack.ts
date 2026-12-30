// Build a hard full-haystack distractor benchmark from longmemeval_oracle.json.
//
// Each output case keeps its true oracle sessions and mixes them with ~40 real
// distractor sessions drawn from unrelated cases (a mix of lexically-overlapping
// "hard" distractors and random sessions), producing realistic ~40-45 session
// (~450-600 turn, ~100k+ token) haystacks with zero external downloads.
//
// Usage:
//   node evals/build-haystack.ts --data evals/data/longmemeval_oracle.json \
//     --out evals/data/longmemeval_haystack_30.json --limit 30 --distractors 40 --seed 42

import { readFileSync, writeFileSync } from "node:fs";
import { contentWords } from "../packages/sdk/src/index.ts";

type Turn = { role: string; content: string; has_answer?: boolean };
type OracleCase = {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date: string;
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: Turn[][];
  answer_session_ids?: string[];
};

function flag(argv: string[], name: string, fallback: string): string {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : fallback;
}

// Deterministic PRNG (Mulberry32) so haystack benchmarks are reproducible.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stratifiedSample(cases: OracleCase[], limit: number): OracleCase[] {
  const groups = new Map<string, OracleCase[]>();
  for (const c of cases) {
    const key = c.question_type || "unknown";
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }
  const buckets = [...groups.values()];
  const out: OracleCase[] = [];
  let idx = 0;
  while (out.length < limit) {
    let added = false;
    for (const b of buckets) {
      if (idx < b.length && out.length < limit) {
        out.push(b[idx]!);
        added = true;
      }
    }
    if (!added) break;
    idx++;
  }
  return out;
}

const argv = process.argv.slice(2);
const dataPath = flag(argv, "--data", "evals/data/longmemeval_oracle.json");
const outPath = flag(argv, "--out", "evals/data/longmemeval_haystack_30.json");
const limit = Number(flag(argv, "--limit", "30"));
const numDistractors = Number(flag(argv, "--distractors", "40"));
const seed = Number(flag(argv, "--seed", "42"));
const rand = mulberry32(seed);

const allCases = JSON.parse(readFileSync(dataPath, "utf8")) as OracleCase[];
const selected = stratifiedSample(allCases, limit);

// Pool every session from all 500 cases with precomputed lowercase token set.
type PoolEntry = {
  sourceCaseId: string;
  sessionId: string;
  date: string;
  turns: Turn[];
  words: Set<string>;
};
const pool: PoolEntry[] = [];
for (const c of allCases) {
  for (let i = 0; i < c.haystack_sessions.length; i++) {
    const turns = c.haystack_sessions[i]!;
    const stripped = turns.map((t) => ({ role: t.role, content: t.content }));
    const text = stripped.map((t) => t.content).join(" ");
    const words = new Set(contentWords(text.slice(0, 1200)));
    pool.push({
      sourceCaseId: c.question_id,
      sessionId: c.haystack_session_ids[i] ?? `${c.question_id}_s${i}`,
      date: c.haystack_dates[i] ?? c.question_date,
      turns: stripped,
      words,
    });
  }
}

const outCases: OracleCase[] = [];
let totalSessions = 0;
let totalTurns = 0;
let totalChars = 0;

for (const c of selected) {
  const qWords = contentWords(c.question);
  const hardCount = Math.floor(numDistractors * 0.5);
  const eligible = pool.filter((p) => p.sourceCaseId !== c.question_id);

  // Score hard distractors by lexical overlap with the question (realistic topical noise).
  const scored: { entry: PoolEntry; overlap: number; tie: number }[] = [];
  for (const entry of eligible) {
    let overlap = 0;
    for (const w of qWords) if (entry.words.has(w)) overlap++;
    if (overlap > 0) scored.push({ entry, overlap, tie: rand() });
  }
  scored.sort((a, b) => b.overlap - a.overlap || a.tie - b.tie);

  const chosen = new Set<PoolEntry>();
  const distractors: PoolEntry[] = [];
  for (const s of scored) {
    if (distractors.length >= hardCount) break;
    if (chosen.has(s.entry)) continue;
    chosen.add(s.entry);
    distractors.push(s.entry);
  }
  // Fill remainder with deterministic random sessions from unrelated cases.
  let guard = 0;
  while (distractors.length < numDistractors && guard < pool.length * 2) {
    guard++;
    const pick = eligible[Math.floor(rand() * eligible.length)]!;
    if (chosen.has(pick)) continue;
    chosen.add(pick);
    distractors.push(pick);
  }

  // Combine oracle sessions + distractor sessions and shuffle deterministically.
  const combined: { sessionId: string; date: string; turns: Turn[]; isAnswer: boolean }[] = [];
  for (let i = 0; i < c.haystack_sessions.length; i++) {
    combined.push({
      sessionId: c.haystack_session_ids[i] ?? `${c.question_id}_ans_${i}`,
      date: c.haystack_dates[i] ?? c.question_date,
      turns: c.haystack_sessions[i]!,
      isAnswer: true,
    });
  }
  for (const d of distractors) {
    combined.push({
      sessionId: `dist_${d.sessionId}`,
      date: d.date,
      turns: d.turns,
      isAnswer: false,
    });
  }
  // Fisher-Yates shuffle
  for (let i = combined.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = combined[i]!;
    combined[i] = combined[j]!;
    combined[j] = tmp;
  }

  const outCase: OracleCase = {
    question_id: c.question_id,
    question_type: c.question_type,
    question: c.question,
    answer: c.answer,
    question_date: c.question_date,
    haystack_dates: combined.map((x) => x.date),
    haystack_session_ids: combined.map((x) => x.sessionId),
    haystack_sessions: combined.map((x) => x.turns),
    answer_session_ids: combined.filter((x) => x.isAnswer).map((x) => x.sessionId),
  };
  totalSessions += combined.length;
  totalTurns += combined.reduce((s, x) => s + x.turns.length, 0);
  totalChars += combined.reduce((s, x) => s + x.turns.reduce((st, t) => st + t.content.length, 0), 0);
  outCases.push(outCase);
}

writeFileSync(outPath, JSON.stringify(outCases));
console.log(
  `built ${outPath}: ${outCases.length} cases | avg ${(totalSessions / outCases.length).toFixed(1)} sessions | avg ${(totalTurns / outCases.length).toFixed(0)} turns | avg ~${Math.round(totalChars / 4 / outCases.length)} tokens/case`,
);
