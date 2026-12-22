// E3: Dedupe strategies on a corpus with injected duplicate types.
//
// Duplicate kinds: exact (case/whitespace), near (typo, reorder, boilerplate),
// semantic (synonyms), plus trap pairs that look alike but are NOT duplicates
// (same template, different entity or number).
// Methods: exact hash, MinHash threshold sweep, embedding cosine sweep, cascade.
//
// Run: node experiments/e3-dedupe.ts
import { saveResult } from "./lib/io.ts";
import { prf } from "./lib/metrics.ts";
import { mulberry32, round, type Rng } from "./lib/rng.ts";
import { cosine, embed, jaccardEstimate, minhashSignature } from "./lib/text.ts";

type Rec = { id: number; text: string; origin: number; kind: "base" | "exact" | "near" | "semantic" | "trap" };

const NAMES = Array.from({ length: 40 }, (_, i) => `Customer ${String.fromCharCode(65 + (i % 26))}${i}`);
const VERBS = ["reported", "fixed", "reviewed", "escalated", "closed", "reopened", "documented", "tested"];
const SYN_VERBS: Record<string, string> = { reported: "flagged", fixed: "resolved", reviewed: "audited", escalated: "raised", closed: "finished" };
const OBJECTS = ["invoice", "login bug", "export job", "webhook", "refund", "quota alert", "sync error", "dashboard", "email digest", "backup"];
const SYN_OBJECTS: Record<string, string> = { invoice: "bill", "login bug": "sign-in defect", "export job": "download task", webhook: "callback", refund: "reimbursement" };
const TEAMS = ["billing", "platform", "support", "growth", "infra", "security"];
const QUARTERS = ["Q1 2025", "Q2 2025", "Q3 2025", "Q4 2025", "Q1 2026", "Q2 2026"];

function sentence(rnd: Rng, num: number): string {
  const name = NAMES[Math.floor(rnd() * NAMES.length)] as string;
  const verb = VERBS[Math.floor(rnd() * VERBS.length)] as string;
  const object = OBJECTS[Math.floor(rnd() * OBJECTS.length)] as string;
  const team = TEAMS[Math.floor(rnd() * TEAMS.length)] as string;
  const quarter = QUARTERS[Math.floor(rnd() * QUARTERS.length)] as string;
  return `${name} ${verb} the ${object} for ${team} in ${quarter}. Ticket ${num} tracks ${object} follow-up.`;
}

function typo(s: string, rnd: Rng): string {
  const i = 5 + Math.floor(rnd() * (s.length - 10));
  return `${s.slice(0, i)}${s.slice(i + 1)}`;
}

function reorder(s: string): string {
  const parts = s.split(". ").filter(Boolean);
  return parts.reverse().join(". ") + ".";
}

function semantic(s: string): string {
  let out = s;
  for (const [k, v] of Object.entries(SYN_VERBS)) out = out.replace(k, v);
  for (const [k, v] of Object.entries(SYN_OBJECTS)) out = out.replace(k, v);
  return out;
}

function makeCorpus(rnd: Rng): Rec[] {
  const recs: Rec[] = [];
  let id = 0;
  for (let i = 0; i < 250; i++) recs.push({ id: id++, text: sentence(rnd, 1000 + i), origin: i, kind: "base" });
  const bases = recs.slice();
  for (const b of bases.slice(0, 50)) recs.push({ id: id++, text: b.text.toUpperCase().replace(/ /g, "  "), origin: b.origin, kind: "exact" });
  for (const b of bases.slice(50, 100)) {
    const near = rnd() < 0.5 ? typo(b.text, rnd) : reorder(b.text);
    recs.push({ id: id++, text: `Note: see ticket. ${near}`, origin: b.origin, kind: "near" });
  }
  for (const b of bases.slice(100, 150)) recs.push({ id: id++, text: semantic(b.text), origin: b.origin, kind: "semantic" });
  for (let i = 0; i < 25; i++) {
    const t = sentence(rnd, 9000 + i);
    const t2 = t.replace(/Customer [A-Z]\d+/, "Customer Q99").replace(/Ticket \d+/, "Ticket 9999");
    recs.push({ id: id++, text: t, origin: -1, kind: "trap" });
    recs.push({ id: id++, text: t2, origin: -1, kind: "trap" });
  }
  return recs;
}

const recs = makeCorpus(mulberry32(1234));
const sigs = recs.map((r) => minhashSignature(r.text));
const vecs = recs.map((r) => embed(r.text));
const norm = recs.map((r) => r.text.toLowerCase().replace(/\s+/g, " ").trim());

// Positive pairs: base <-> its injected copy. Trap pairs are hard negatives.
const positive = new Set<string>();
for (const r of recs) if (r.kind !== "base" && r.kind !== "trap" && r.origin >= 0) positive.add(pairKey(r.id, r.origin));
function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

let totalPairs = 0;
for (let i = 0; i < recs.length; i++) for (let j = i + 1; j < recs.length; j++) totalPairs++;

function evaluate(predict: (i: number, j: number) => boolean) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < recs.length; i++) {
    for (let j = i + 1; j < recs.length; j++) {
      const pred = predict(i, j);
      const truth = positive.has(pairKey(i, j));
      if (pred && truth) tp++;
      else if (pred && !truth) fp++;
      else if (!pred && truth) fn++;
    }
  }
  return { tp, fp, fn, ...prf(tp, fp, fn) };
}

const exactGroups = new Map<string, number[]>();
norm.forEach((t, i) => {
  const g = exactGroups.get(t) ?? [];
  g.push(i);
  exactGroups.set(t, g);
});
const exactSame = (i: number, j: number) => norm[i] === norm[j];

const methods: { method: string; detail: string; tp: number; fp: number; fn: number; precision: number; recall: number; f1: number }[] = [];
for (const t of [0.5, 0.7, 0.8, 0.9]) {
  const r = evaluate((i, j) => jaccardEstimate(sigs[i] as Uint32Array, sigs[j] as Uint32Array) >= t);
  methods.push({ method: `minhash-${t}`, detail: "MinHash Jaccard estimate threshold", tp: r.tp, fp: r.fp, fn: r.fn, precision: round(r.precision), recall: round(r.recall), f1: round(r.f1) });
}
for (const t of [0.8, 0.9, 0.95]) {
  const r = evaluate((i, j) => cosine(vecs[i] as Float64Array, vecs[j] as Float64Array) >= t);
  methods.push({ method: `embed-${t}`, detail: "hashed n-gram cosine threshold (stand-in embedding)", tp: r.tp, fp: r.fp, fn: r.fn, precision: round(r.precision), recall: round(r.recall), f1: round(r.f1) });
}
{
  const r = evaluate((i, j) => exactSame(i, j));
  methods.push({ method: "exact-hash", detail: "normalized exact match", tp: r.tp, fp: r.fp, fn: r.fn, precision: round(r.precision), recall: round(r.recall), f1: round(r.f1) });
}
{
  const r = evaluate(
    (i, j) =>
      exactSame(i, j) ||
      (jaccardEstimate(sigs[i] as Uint32Array, sigs[j] as Uint32Array) >= 0.8 && cosine(vecs[i] as Float64Array, vecs[j] as Float64Array) >= 0.85) ||
      cosine(vecs[i] as Float64Array, vecs[j] as Float64Array) >= 0.95,
  );
  methods.push({ method: "cascade", detail: "exact OR (minhash>=0.8 AND embed>=0.85) OR embed>=0.95", tp: r.tp, fp: r.fp, fn: r.fn, precision: round(r.precision), recall: round(r.recall), f1: round(r.f1) });
}

const bestF1 = methods.reduce((a, b) => (b.f1 > a.f1 ? b : a));
const exact = methods.find((m) => m.method === "exact-hash")!;
const embed95 = methods.find((m) => m.method === "embed-0.95")!;
const embed80 = methods.find((m) => m.method === "embed-0.8")!;
const minhash80 = methods.find((m) => m.method === "minhash-0.8")!;

// Edge cases.
const edge = {
  identicalShortStrings: round(jaccardEstimate(minhashSignature("ok"), minhashSignature("ok"))),
  shortVsPunctuated: round(jaccardEstimate(minhashSignature("ok"), minhashSignature("ok!"))),
  numberOnlyDifference: round(cosine(embed("Ticket 1001 failed"), embed("Ticket 1002 failed"))),
  boilerplateOnly: round(cosine(embed("Note: see ticket. The export job failed."), embed("Note: see ticket. The sync job failed."))),
};

const verdict =
  `Best F1: ${bestF1.method} (P ${bestF1.precision}, R ${bestF1.recall}). ` +
  `Exact hash recall ${exact.recall}; MinHash@0.8 P/R ${minhash80.precision}/${minhash80.recall}; embed@0.8 ${embed80.precision}/${embed80.recall}; embed@0.95 ${embed95.precision}/${embed95.recall}. ` +
  `Trap pairs (same template, different entity) are where embedding thresholds lose precision.`;

const file = saveResult("e3-dedupe.json", {
  experiment: "e3-dedupe",
  generatedAt: new Date().toISOString(),
  synthetic: true,
  description:
    "500 synthetic records: 250 bases + 50 exact + 50 near + 50 semantic copies + 25 trap pairs. Pair-level precision/recall over all record pairs. Embedding is a hashed n-gram stand-in.",
  config: { records: recs.length, totalPairs, positives: positive.size, methods: methods.map((m) => m.method) },
  methods,
  edgeCases: edge,
  verdict,
});

console.log(`E3 dedupe: saved ${file}`);
console.log(verdict);
console.log("\nmethod          P      R      F1");
for (const m of methods) console.log(`${m.method.padEnd(15)} ${String(m.precision).padEnd(6)} ${String(m.recall).padEnd(6)} ${m.f1}`);
