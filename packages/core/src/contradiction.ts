// Rule-based contradiction and staleness check.
//
// THIS IS A HEURISTIC, NOT A MODEL. It compares two texts with surface rules:
// shared content words, negation polarity, and differing value slots (numbers,
// codes, the object after "prefers/by/uses"). FINDINGS.md E4 measured surface
// rules at 0.778 detection with 0.500 false positives on 36 crafted pairs -
// useful for a review queue, not for automatic invalidation. Confidence values
// below are rule strengths, not calibrated probabilities.
//
// Nothing here changes memory state. The SDK records a review item and an edge;
// a human (or an explicit resolve call) decides what happens.

import { contentWords, cosine, embed, tokenize } from "./text.ts";

export type ContradictionKind = "contradiction" | "update" | "none";

export type ContradictionCheck = {
  candidate: boolean;
  kind: ContradictionKind;
  confidence: number;
  reason: string;
  sharedTerms: string[];
};

const NEGATIONS = ["not", "no", "never", "none", "cannot", "without", "n't", "isn't", "doesn't", "don't", "didn't", "wasn't", "won't"];
const TEMPORAL = ["now", "no longer", "moved", "updated", "changed", "as of", "since", "previously", "formerly", "instead"];

function negationCount(text: string): number {
  const toks = tokenize(text);
  let n = 0;
  for (const t of toks) if (NEGATIONS.includes(t)) n++;
  return n;
}

function numbers(text: string): string[] {
  return text.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
}

function codes(text: string): string[] {
  return text.match(/\b[A-Z]{2,}[-_]?\d+\b/g) ?? [];
}

// The value after a preference / usage verb, e.g. "prefers invoices by email"
// -> "email"; "uses postgres" -> "postgres".
function preferenceTail(text: string): string | null {
  const m = text.match(/\b(?:prefers?|likes?|wants?|uses?|chose|choose|moved to|based in|lives in)\b\s+(.+)$/i);
  if (!m || !m[1]) return null;
  const tail = contentWords(m[1]).join(" ");
  return tail.length > 0 ? tail : null;
}

function templateOverlap(a: string, b: string, shared: string[]): number {
  const wa = new Set(contentWords(a));
  const wb = new Set(contentWords(b));
  const union = new Set([...wa, ...wb]);
  return union.size === 0 ? 0 : shared.length / union.size;
}

// Topic similarity ignoring numbers, so a changed figure does not hide the
// fact that two statements are about the same thing.
function nonNumericOverlap(a: string, b: string): number {
  const clean = (t: string) => new Set(contentWords(t).filter((w) => !/^\d+(\.\d+)?$/.test(w)));
  const wa = clean(a);
  const wb = clean(b);
  const union = new Set([...wa, ...wb]);
  if (union.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / union.size;
}

// Embedding gate: FINDINGS E4 measured rules+embedding-gate at 0.722 detection
// with 0.389 false positives, versus 0.778/0.500 for surface rules alone.
// The default gate similarity is the hash-embedding stand-in; the SDK passes
// its configured embedding provider so the gate uses the same vectors as
// retrieval. The rules around it are unchanged heuristics, not a model.
export const CONTRADICTION_GATE = 0.5;

export function checkContradiction(
  a: string,
  b: string,
  gate = CONTRADICTION_GATE,
  opts: { similarity?: (a: string, b: string) => number; label?: string } = {},
): ContradictionCheck {
  const shared = contentWords(a).filter((w) => contentWords(b).includes(w));
  const sharedTerms = [...new Set(shared)];
  const overlap = templateOverlap(a, b, sharedTerms);
  const negA = negationCount(a);
  const negB = negationCount(b);
  const numsA = numbers(a);
  const numsB = numbers(b);
  const codesA = codes(a);
  const codesB = codes(b);
  const tailA = preferenceTail(a);
  const tailB = preferenceTail(b);
  const temporal = TEMPORAL.some((t) => a.toLowerCase().includes(t) || b.toLowerCase().includes(t));

  const base = { sharedTerms };

  if (sharedTerms.length < 2) {
    return { ...base, candidate: false, kind: "none", confidence: 0, reason: "too few shared content terms" };
  }

  const similarity = (opts.similarity ?? ((x, y) => cosine(embed(x), embed(y))))(a, b);
  if (similarity < gate) {
    return {
      ...base,
      candidate: false,
      kind: "none",
      confidence: 0,
      reason: `embedding gate ${similarity.toFixed(2)} < ${gate} (${opts.label ?? "hash-embedding stand-in"})`,
    };
  }

  // Rule 1: negation polarity differs on a shared topic.
  if ((negA > 0) !== (negB > 0)) {
    return {
      ...base,
      candidate: true,
      kind: temporal ? "update" : "contradiction",
      confidence: Math.min(0.8, 0.55 + 0.05 * sharedTerms.length),
      reason: `negation polarity differs (${negA} vs ${negB} negations) on ${sharedTerms.length} shared terms`,
    };
  }

  // Rule 2: same preference/usage frame with a different value.
  if (tailA && tailB && tailA !== tailB) {
    const sameFrame = overlap >= 0.3;
    if (sameFrame) {
      return {
        ...base,
        candidate: true,
        kind: temporal ? "update" : "contradiction",
        confidence: Math.min(0.85, 0.5 + overlap * 0.5),
        reason: `same assertion frame, different value ("${tailA}" vs "${tailB}")`,
      };
    }
  }

  // Rule 3: same topic, different numbers or codes => likely an update.
  {
    const topicSim = nonNumericOverlap(a, b);
    const numDiff = numsA.length > 0 && numsB.length > 0 && numsA.join(",") !== numsB.join(",");
    const codeDiff = codesA.length > 0 && codesB.length > 0 && codesA.join(",") !== codesB.join(",");
    if (topicSim >= 0.2 && (numDiff || codeDiff)) {
      return {
        ...base,
        candidate: true,
        kind: "update",
        confidence: 0.5 + Math.min(0.25, topicSim * 0.25),
        reason: `same topic with different ${numDiff ? "numbers" : "codes"} (${(numDiff ? numsA : codesA).join("/")} vs ${(numDiff ? numsB : codesB).join("/")})`,
      };
    }
  }

  // Rule 4: explicit temporal language plus a shared topic.
  if (temporal && overlap >= 0.25) {
    return {
      ...base,
      candidate: true,
      kind: "update",
      confidence: 0.45,
      reason: "temporal language (now/no longer/moved) with shared topic",
    };
  }

  return {
    ...base,
    candidate: false,
    kind: "none",
    confidence: 0,
    reason: `shared topic but no rule fired (overlap ${overlap.toFixed(2)}, embedding ${similarity.toFixed(2)})`,
  };
}

// Staleness is 0..1: how likely an older memory is out of date given a newer
// candidate. Heuristic: contradiction candidates are staler than plain updates,
// and time gap adds a little.
export function stalenessScore(kind: ContradictionKind, confidence: number, ageDays: number): number {
  if (kind === "none") return 0;
  const base = kind === "contradiction" ? 0.6 : 0.45;
  const time = Math.min(0.3, Math.max(0, ageDays) / 365);
  return Math.min(1, base * confidence + time);
}
