// Zero-LLM-variance regression guardrail for Lumind retrieval and packing.
//
// Measures exact oracle `has_answer` turn recall (`inPack`, `inDigest`),
// `goldInContext`, mean tokens, and p95 retrieval latency across a frozen
// stratified slice, per question category. Exits non-zero if key thresholds
// regress below the checked-in baseline.
//
// Usage:
//   node evals/guardrail.ts --data evals/data/longmemeval_oracle.json --limit 30 --budget 4000
//   node evals/guardrail.ts --data evals/data/longmemeval_haystack_30.json --limit 18 --budget 4000 --embedding hash

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createLumind, parseReferenceDate } from "../packages/sdk/src/index.ts";

type Turn = { role?: string; content: string; has_answer?: boolean };
type EvalRow = {
  question_id: string;
  question_type?: string;
  question: string;
  answer: string;
  question_date?: string;
  haystack_dates?: string[];
  haystack_sessions: Turn[][];
};

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function stratifiedSample(cases: EvalRow[], limit: number): EvalRow[] {
  if (limit >= cases.length) return cases;
  const groups = new Map<string, EvalRow[]>();
  for (const c of cases) {
    const key = c.question_type ?? "unknown";
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }
  const buckets = [...groups.values()];
  const out: EvalRow[] = [];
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

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)]! * 10) / 10;
}

type CategoryStats = {
  cases: number;
  turns: number;
  inPack: number;
  inDigest: number;
  fullCaseRecall: number;
};

type GuardrailResult = {
  generatedAt: string;
  data: string;
  embedding: string;
  budget: number;
  cases: number;
  totalTurns: number;
  inPack: number;
  inPackRate: number;
  inDigest: number;
  inDigestRate: number;
  fullCaseRecall: number;
  meanTokens: number;
  p95PackMs: number;
  byCategory: Record<string, CategoryStats>;
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dataPath = flag(argv, "--data") ?? "evals/data/longmemeval_oracle.json";
  const limit = Number(flag(argv, "--limit") ?? "30");
  const budget = Number(flag(argv, "--budget") ?? "4000");
  const embedding = (flag(argv, "--embedding") ?? "auto") as "auto" | "hash" | "local";
  const baselinePath = flag(argv, "--baseline");
  const writeBaseline = flag(argv, "--write-baseline");
  const maxTurnChars = Number(flag(argv, "--max-turn-chars") ?? "1800");

  const all = JSON.parse(readFileSync(dataPath, "utf8")) as EvalRow[];
  const cases = stratifiedSample(all, limit);

  let totalTurns = 0;
  let inPackTotal = 0;
  let inDigestTotal = 0;
  let fullCaseRecall = 0;
  const tokenCounts: number[] = [];
  const packLatencies: number[] = [];
  const byCategory: Record<string, CategoryStats> = {};
  const misses: string[] = [];
  const digestMisses: string[] = [];

  for (let ci = 0; ci < cases.length; ci++) {
    const c = cases[ci]!;
    const cat = c.question_type ?? "unknown";
    const stats = (byCategory[cat] ??= { cases: 0, turns: 0, inPack: 0, inDigest: 0, fullCaseRecall: 0 });
    stats.cases += 1;

    const lm = createLumind({ dbPath: ":memory:", embedding });
    const ansIds: { id: string; tag: string }[] = [];
    try {
      for (let si = 0; si < c.haystack_sessions.length; si++) {
        const sess = c.haystack_sessions[si]!;
        const date = c.haystack_dates?.[si];
        const validAt = parseReferenceDate(date)?.toISOString();
        const parent = `${c.question_id}:p${si + 1}`;
        for (let ti = 0; ti < sess.length; ti++) {
          const turn = sess[ti]!;
          const content = (turn.content ?? "").trim();
          if (!content) continue;
          const r = await lm.remember({
            content: content.length > maxTurnChars ? content.slice(0, maxTurnChars) : content,
            scope: { namespace: "eval" },
            source: { kind: "chat" },
            validAt,
            metadata: {
              passage: si + 1,
              chunkParent: parent,
              chunkIndex: ti,
              totalChunks: sess.length,
              ...(date ? { sessionDate: date } : {}),
              ...(turn.role ? { role: turn.role } : {}),
            },
          });
          if (turn.has_answer) ansIds.push({ id: r.memory.id, tag: `s${si + 1}t${ti + 1}` });
        }
      }

      const t0 = performance.now();
      const packed = await lm.pack({
        query: c.question,
        scope: { namespace: "eval" },
        budgetTokens: budget,
        k: 160,
      });
      packLatencies.push(performance.now() - t0);
      tokenCounts.push(packed.tokens);

      const digest = packed.context.includes("## Key Facts")
        ? (packed.context.split("## Primary Evidence")[0] ?? "")
        : "";
      let caseMissed = 0;
      const missedTags: string[] = [];
      let caseDigestMissed = 0;
      const digestMissedTags: string[] = [];
      for (const a of ansIds) {
        totalTurns += 1;
        stats.turns += 1;
        const pos = packed.items.findIndex((i) => i.memoryId === a.id);
        if (pos >= 0) {
          inPackTotal += 1;
          stats.inPack += 1;
          if (digest.includes(`| E${pos + 1}]`)) {
            inDigestTotal += 1;
            stats.inDigest += 1;
          } else {
            caseDigestMissed += 1;
            digestMissedTags.push(a.tag);
          }
        } else {
          caseMissed += 1;
          missedTags.push(a.tag);
        }
      }
      if (caseMissed === 0) {
        fullCaseRecall += 1;
        stats.fullCaseRecall += 1;
      } else {
        misses.push(`${c.question_id} (${cat}): missed ${caseMissed}/${ansIds.length} [${missedTags.join(",")}] ${c.question.slice(0, 60)}`);
      }
      if (caseDigestMissed > 0) {
        digestMisses.push(`${c.question_id} (${cat}): in pack but not in digest ${caseDigestMissed}/${ansIds.length} [${digestMissedTags.join(",")}] ${c.question.slice(0, 60)}`);
      }
    } finally {
      lm.close();
    }
  }

  const result: GuardrailResult = {
    generatedAt: new Date().toISOString(),
    data: dataPath,
    embedding,
    budget,
    cases: cases.length,
    totalTurns,
    inPack: inPackTotal,
    inPackRate: Math.round((inPackTotal / Math.max(1, totalTurns)) * 1000) / 1000,
    inDigest: inDigestTotal,
    inDigestRate: Math.round((inDigestTotal / Math.max(1, totalTurns)) * 1000) / 1000,
    fullCaseRecall,
    meanTokens: Math.round(tokenCounts.reduce((a, b) => a + b, 0) / Math.max(1, tokenCounts.length)),
    p95PackMs: p95(packLatencies),
    byCategory,
  };

  console.log(`\nGuardrail (${dataPath}, embedding=${embedding}, cases=${result.cases}, budget=${budget})`);
  console.log(`  inPack: ${result.inPack}/${result.totalTurns} (${(result.inPackRate * 100).toFixed(1)}%)`);
  console.log(`  inDigest: ${result.inDigest}/${result.totalTurns} (${(result.inDigestRate * 100).toFixed(1)}%)`);
  console.log(`  fullCaseRecall: ${result.fullCaseRecall}/${result.cases}`);
  console.log(`  meanTokens: ${result.meanTokens} | p95 pack: ${result.p95PackMs}ms`);
  for (const [cat, s] of Object.entries(byCategory)) {
    const ip = ((s.inPack / Math.max(1, s.turns)) * 100).toFixed(1);
    const id = ((s.inDigest / Math.max(1, s.turns)) * 100).toFixed(1);
    console.log(`    ${cat}: inPack=${s.inPack}/${s.turns} (${ip}%) inDigest=${s.inDigest}/${s.turns} (${id}%) full=${s.fullCaseRecall}/${s.cases}`);
  }
  if (misses.length > 0) {
    console.log("  misses:");
    for (const m of misses.slice(0, 20)) console.log(`    - ${m}`);
  }
  if (digestMisses.length > 0) {
    console.log("  digest misses (in pack, not in Key Facts):");
    for (const m of digestMisses.slice(0, 20)) console.log(`    - ${m}`);
  }

  if (writeBaseline) {
    mkdirSync(dirname(writeBaseline), { recursive: true });
    writeFileSync(writeBaseline, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`  wrote baseline: ${writeBaseline}`);
  }

  if (baselinePath && existsSync(baselinePath)) {
    const base = JSON.parse(readFileSync(baselinePath, "utf8")) as GuardrailResult;
    const failures: string[] = [];
    if (result.inPackRate + 0.02 < base.inPackRate) {
      failures.push(`inPackRate dropped ${base.inPackRate} -> ${result.inPackRate}`);
    }
    if (typeof base.inDigestRate === "number" && result.inDigestRate + 0.02 < base.inDigestRate) {
      failures.push(`inDigestRate dropped ${base.inDigestRate} -> ${result.inDigestRate} (${result.inDigest} vs baseline ${base.inDigest})`);
    }
    for (const guardCat of ["multi-session", "knowledge-update"]) {
      const bCat = base.byCategory[guardCat];
      const rCat = result.byCategory[guardCat];
      if (!bCat || !rCat) continue;
      const bRate = bCat.inPack / Math.max(1, bCat.turns);
      const rRate = rCat.inPack / Math.max(1, rCat.turns);
      if (rRate + 0.001 < bRate) {
        failures.push(`${guardCat} inPack dropped ${bCat.inPack}/${bCat.turns} -> ${rCat.inPack}/${rCat.turns}`);
      }
    }
    if (failures.length > 0) {
      console.error("\nGUARDRAIL REGRESSION FAILED:");
      for (const f of failures) console.error(`  - ${f}`);
      process.exitCode = 1;
    } else {
      console.log("\nGUARDRAIL PASSED (no regression vs baseline)");
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
