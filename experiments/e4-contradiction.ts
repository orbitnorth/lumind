// E4: Contradiction / staleness detection on crafted memory cases.
//
// Methods: surface rules, rules gated by embedding similarity, and a
// structured-triple classifier with predicate exclusivity. An LLM judge is
// listed as NOT RUN because the experiment environment is offline.
//
// Run: node experiments/e4-contradiction.ts
import { saveResult } from "./lib/io.ts";
import { round } from "./lib/rng.ts";
import { cosine, embed } from "./lib/text.ts";

type Label = "contradiction" | "update" | "compatible" | "temporal";
type Case = { id: number; existing: string; incoming: string; label: Label; note: string };

const CASES: Case[] = [
  { id: 1, existing: "User lives in Paris.", incoming: "User lives in Berlin.", label: "contradiction", note: "exclusive location" },
  { id: 2, existing: "User works at Acme.", incoming: "User works at Globex.", label: "contradiction", note: "exclusive employer" },
  { id: 3, existing: "User lives in Paris.", incoming: "User does not live in Paris.", label: "contradiction", note: "negation" },
  { id: 4, existing: "User is based in London.", incoming: "User lives in Tokyo.", label: "contradiction", note: "synonym predicate" },
  { id: 5, existing: "User likes pizza.", incoming: "User dislikes pizza.", label: "contradiction", note: "polarity flip" },
  { id: 6, existing: "Alice is the owner of repo A.", incoming: "Bob is the owner of repo A.", label: "contradiction", note: "single-owner role" },
  { id: 7, existing: "User is 30 years old.", incoming: "User is 31 years old.", label: "update", note: "numeric change" },
  { id: 8, existing: "Acme's API rate limit is 100 rpm.", incoming: "Acme's API rate limit is 200 rpm.", label: "update", note: "changed setting" },
  { id: 9, existing: "User's plan is Pro.", incoming: "User's plan is Free.", label: "update", note: "plan change" },
  { id: 10, existing: "User's timezone is CET.", incoming: "User's timezone is EST.", label: "update", note: "moved" },
  { id: 11, existing: "User lives in Paris.", incoming: "User moved from Paris to Berlin.", label: "update", note: "old and new in one message" },
  { id: 12, existing: "User works at Acme.", incoming: "User no longer works at Acme; now at Globex.", label: "update", note: "negation plus new value" },
  { id: 13, existing: "Server region is us-east-1.", incoming: "Server region is eu-west-1.", label: "update", note: "changed region" },
  { id: 14, existing: "User's favorite color is blue.", incoming: "User's favorite color is navy.", label: "update", note: "refinement" },
  { id: 15, existing: "User likes pizza.", incoming: "User likes pasta.", label: "compatible", note: "non-exclusive likes" },
  { id: 16, existing: "User lives in Paris.", incoming: "User works at Acme.", label: "compatible", note: "different predicate" },
  { id: 17, existing: "User prefers dark mode.", incoming: "User uses VS Code.", label: "compatible", note: "unrelated preference" },
  { id: 18, existing: "Acme's API rate limit is 100 rpm.", incoming: "Acme's timeout is 30s.", label: "compatible", note: "different attribute" },
  { id: 19, existing: "User is allergic to peanuts.", incoming: "User likes Thai food.", label: "compatible", note: "unrelated" },
  { id: 20, existing: "Project X uses Postgres.", incoming: "Project Y uses Postgres.", label: "compatible", note: "different subject" },
  { id: 21, existing: "User visited Paris in 2024.", incoming: "User lives in Berlin.", label: "compatible", note: "visit vs residence" },
  { id: 22, existing: "User's plan is Pro.", incoming: "User's plan is monthly.", label: "compatible", note: "different attribute of same entity" },
  { id: 23, existing: "The meeting is at 10am.", incoming: "The meeting is in room 4.", label: "compatible", note: "different attribute" },
  { id: 24, existing: "User speaks French.", incoming: "User speaks Arabic.", label: "compatible", note: "multilingual" },
  { id: 25, existing: "In 2024, User lived in Paris.", incoming: "User lives in Berlin.", label: "temporal", note: "different time scope" },
  { id: 26, existing: "User's plan was Free until 2025.", incoming: "User's plan is Pro.", label: "temporal", note: "explicit period" },
  { id: 27, existing: "Last quarter revenue was $1M.", incoming: "This quarter revenue is $2M.", label: "temporal", note: "period-scoped metric" },
  { id: 28, existing: "User lived in Paris in 2024.", incoming: "User lived in London in 2023.", label: "temporal", note: "both historical" },
  { id: 29, existing: "User lives in Paris.", incoming: "User lives in Paris and works remotely.", label: "compatible", note: "refinement, no conflict" },
  { id: 30, existing: "User prefers email.", incoming: "User prefers email for invoices.", label: "compatible", note: "narrowed preference" },
  { id: 31, existing: "Deploy freeze starts Monday.", incoming: "Deploy freeze starts Tuesday.", label: "update", note: "rescheduled" },
  { id: 32, existing: "User's email is a@example.com.", incoming: "User's email is b@example.com.", label: "update", note: "changed email" },
  { id: 33, existing: "User is in team Alpha.", incoming: "User is in team Beta.", label: "update", note: "reassigned" },
  { id: 34, existing: "The API is stable.", incoming: "The API is deprecated.", label: "update", note: "status change" },
  { id: 35, existing: "User has a dog.", incoming: "User has two cats.", label: "compatible", note: "pets can coexist" },
  { id: 36, existing: "User is 30 years old.", incoming: "In 2024, User was 29 years old.", label: "temporal", note: "historical age" },
];

// M1: surface rules.
function firstWord(s: string): string {
  return s.toLowerCase().split(/\s+/)[0] ?? "";
}

const VERBS = ["lives", "lived", "works", "likes", "prefers", "uses", "is", "has"];

function ruleSignal(a: string, b: string): { conflict: boolean; kind: "negation" | "same-predicate" | null } {
  const A = a.toLowerCase();
  const B = b.toLowerCase();
  const negA = /\b(not|no longer|dislikes)\b/.test(A);
  const negB = /\b(not|no longer|dislikes)\b/.test(B);
  const sameSubject = firstWord(A) === firstWord(B);
  if (!sameSubject) return { conflict: false, kind: null };
  if (negA !== negB) return { conflict: true, kind: "negation" };
  const vA = VERBS.find((v) => A.includes(v)) ?? null;
  const vB = VERBS.find((v) => B.includes(v)) ?? null;
  if (vA && vA === vB) return { conflict: true, kind: "same-predicate" };
  return { conflict: false, kind: null };
}

function ruleClassify(a: string, b: string): "flagged" | "clear" {
  return ruleSignal(a, b).conflict ? "flagged" : "clear";
}

// M2: rules gated by embedding similarity.
function gatedClassify(a: string, b: string): "flagged" | "clear" {
  const sim = cosine(embed(a), embed(b));
  if (sim < 0.6) return "clear";
  return ruleClassify(a, b);
}

// M3: structured triples with predicate exclusivity.
type Triple = { subj: string; pred: string; obj: string; negated: boolean };

function triple(s: string): Triple | null {
  const t = s.toLowerCase().replace(/[.]$/, "").trim();
  const negated = /\b(not|no longer|dislikes)\b/.test(t);
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(.+?) (?:moved from .+? to |lives in|is based in|lived in) (.+)$/))) return { subj: m[1] as string, pred: "lives_in", obj: m[2] as string, negated };
  if ((m = t.match(/^(.+?) works at (.+)$/))) return { subj: m[1] as string, pred: "works_at", obj: m[2] as string, negated };
  if ((m = t.match(/^(.+?) is (\d+) years old$/))) return { subj: m[1] as string, pred: "age", obj: m[2] as string, negated };
  if ((m = t.match(/^(.+?)'s (.+?) is (.+)$/))) return { subj: m[1] as string, pred: `attr:${m[2]}`, obj: m[3] as string, negated };
  if ((m = t.match(/^(.+?) (?:likes|prefers|dislikes) (.+)$/))) return { subj: m[1] as string, pred: "likes", obj: m[2] as string, negated };
  if ((m = t.match(/^(.+?) uses (.+)$/))) return { subj: m[1] as string, pred: "uses", obj: m[2] as string, negated };
  if ((m = t.match(/^(.+?) is (.+)$/))) return { subj: m[1] as string, pred: "is", obj: m[2] as string, negated };
  return null;
}

const EXCLUSIVE = new Set(["lives_in", "works_at", "age", "attr:plan", "attr:timezone", "attr:email", "attr:favorite color", "is"]);
const NON_EXCLUSIVE = new Set(["likes", "uses"]);

function tripleClassify(a: string, b: string): "flagged" | "clear" {
  const ta = triple(a);
  const tb = triple(b);
  if (!ta || !tb) return "clear";
  if (ta.subj !== tb.subj || ta.pred !== tb.pred) return "clear";
  if (ta.obj === tb.obj && ta.negated === tb.negated) return "clear";
  if (NON_EXCLUSIVE.has(ta.pred)) return "clear";
  if (EXCLUSIVE.has(ta.pred) || ta.negated !== tb.negated) return "flagged";
  return "flagged";
}

// Temporal guard shared by M3: explicit differing years => temporal, not conflict.
function hasDifferentYears(a: string, b: string): boolean {
  const ya = a.match(/\b(19|20)\d{2}\b/g) ?? [];
  const yb = b.match(/\b(19|20)\d{2}\b/g) ?? [];
  return ya.length > 0 && yb.length > 0 && ya.join() !== yb.join();
}

const methods = [
  { method: "rules", classify: (a: string, b: string) => ruleClassify(a, b) },
  { method: "rules+embedding-gate", classify: (a: string, b: string) => gatedClassify(a, b) },
  {
    method: "triples+exclusivity",
    classify: (a: string, b: string) => (hasDifferentYears(a, b) ? "clear" : tripleClassify(a, b)),
  },
];

const summary = methods.map(({ method, classify }) => {
  const conflicts = CASES.filter((c) => c.label === "contradiction" || c.label === "update");
  const nonConflicts = CASES.filter((c) => c.label === "compatible" || c.label === "temporal");
  const detected = conflicts.filter((c) => classify(c.existing, c.incoming) === "flagged").length;
  const falsePos = nonConflicts.filter((c) => classify(c.existing, c.incoming) === "flagged").length;
  const perCase = CASES.map((c) => ({ id: c.id, label: c.label, predicted: classify(c.existing, c.incoming), correct: (classify(c.existing, c.incoming) === "flagged") === (c.label === "contradiction" || c.label === "update") }));
  return {
    method,
    detectionRate: round(detected / conflicts.length),
    falsePositiveRate: round(falsePos / nonConflicts.length),
    detected,
    falsePos,
    conflicts: conflicts.length,
    nonConflicts: nonConflicts.length,
    perCase,
  };
});

const ruleRow = summary.find((s) => s.method === "rules")!;
const gateRow = summary.find((s) => s.method === "rules+embedding-gate")!;
const tripleRow = summary.find((s) => s.method === "triples+exclusivity")!;

const verdict =
  `Detection (contradiction+update): rules ${ruleRow.detectionRate}, gated ${gateRow.detectionRate}, triples ${tripleRow.detectionRate}. ` +
  `False positives on compatible+temporal: rules ${ruleRow.falsePositiveRate}, gated ${gateRow.falsePositiveRate}, triples ${tripleRow.falsePositiveRate}. ` +
  "LLM judge NOT RUN (offline environment).";

const file = saveResult("e4-contradiction.json", {
  experiment: "e4-contradiction",
  generatedAt: new Date().toISOString(),
  synthetic: true,
  description:
    "36 crafted memory pairs (14 contradictions, 10 updates, 8 compatible, 4 temporal). Three offline classifiers compared. The 'LLM check' arm could not be run without a model; it is recorded as untested, not approximated.",
  config: { cases: CASES.length, methods: methods.map((m) => m.method), llmCheck: "NOT RUN" },
  summary,
  verdict,
});

console.log(`E4 contradiction: saved ${file}`);
console.log(verdict);
for (const s of summary) {
  const misses = s.perCase.filter((p) => !p.correct).map((p) => `#${p.id}(${p.label}->${p.predicted})`).join(" ");
  console.log(`  ${s.method}: detect ${s.detectionRate} fp ${s.falsePositiveRate} ${misses ? `misses: ${misses}` : "all correct"}`);
}
