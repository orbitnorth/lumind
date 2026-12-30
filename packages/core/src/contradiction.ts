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
const TEMPORAL_RE = /\b(?:now|no longer|moved|updated|changed|as of|since|previously|formerly|instead)\b/i;

function isAtomicStatement(text: string): boolean {
  const t = text.trim();
  if (t.length === 0 || t.length > 160) return false;
  if (t.includes("?")) return false;
  // Multi-sentence conversational turns (e.g. "Thanks! I ran a 5K. Any tips?") are not atomic facts.
  const sentences = t.split(/[.!]\s+(?=[A-Z0-9"'])/).filter((s) => s.trim().length > 0);
  return sentences.length <= 1;
}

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

// The value after a preference/assignment verb or copula, e.g.
// "prefers invoices by email" -> "email"; "uses postgres" -> "postgres";
// "Plan is Enterprise" -> "enterprise"; "timezone is UTC" -> "utc".
// Heuristic slot extraction for contradiction review (not semantic parsing).
function preferenceTail(text: string): string | null {
  const patterns = [
    /\b(?:prefers?|likes?|wants?|uses?|chose|choose|moved to|based in|lives in)\b\s+(.+)$/i,
    /\b(?:happens?|scheduled|runs?|set to|defaults? to)\b\s+(?:on\s+)?(.+)$/i,
    // Copula/value assignment: only when the value is a short terminal slot.
    /\b(?:is|are|was|were)\b\s+([A-Za-z0-9:+./-]+(?:\s+[A-Za-z0-9:+./-]+){0,2})$/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m || !m[1]) continue;
    const words = contentWords(m[1]);
    // Bound value-slot tails so long conversational clauses never pose as slot updates.
    if (words.length > 0 && words.length <= 4) return words.join(" ");
  }
  return null;
}

// Day names/codes often indicate a changed schedule (Fridays -> Tuesdays, UTC -> CET).
const DAY_NAMES = new Set(["monday","tuesday","wednesday","thursday","friday","saturday","sunday","mon","tue","tues","wed","thu","thur","thurs","fri","sat","sun"]);
function dayTokens(text: string): string[] {
  return tokenize(text).filter((t) => DAY_NAMES.has(t));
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
  const wordsA = contentWords(a);
  const wordsB = contentWords(b);
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  const sharedTerms: string[] = [];
  for (const w of setA) {
    if (setB.has(w)) sharedTerms.push(w);
  }
  const unionSize = setA.size + setB.size - sharedTerms.length;
  const overlap = unionSize === 0 ? 0 : sharedTerms.length / unionSize;
  const base = { sharedTerms };

  if (sharedTerms.length === 0) {
    return { ...base, candidate: false, kind: "none", confidence: 0, reason: "too few shared content terms" };
  }

  // Fast exit for non-atomic conversational turns that are not near-identical rewrites.
  const bothAtomic = isAtomicStatement(a) && isAtomicStatement(b);
  if (!bothAtomic && overlap < 0.7) {
    return { ...base, candidate: false, kind: "none", confidence: 0, reason: "non-atomic conversational pair below rewrite overlap" };
  }

  const negA = negationCount(a);
  const negB = negationCount(b);
  const numsA = numbers(a);
  const numsB = numbers(b);
  const codesA = codes(a);
  const codesB = codes(b);
  const tailA = preferenceTail(a);
  const tailB = preferenceTail(b);
  const temporal = TEMPORAL_RE.test(a) || TEMPORAL_RE.test(b);
  const daysA = dayTokens(a);
  const daysB = dayTokens(b);
  const differentDays = daysA.length > 0 && daysB.length > 0 && !daysA.some((d) => daysB.includes(d));

  const similarity = (opts.similarity ?? ((x, y) => cosine(embed(x), embed(y))))(a, b);

  // Raw copula slot capture (preserves leading preposition) to avoid mixing different aspects
  // like "is on Monday" vs "is with Alice".
  const copulaSlot = (text: string): string | null => {
    const m = text.match(/\b(?:is|are|was|were)\b\s+([A-Za-z0-9:+./-]+(?:\s+[A-Za-z0-9:+./-]+){0,2})$/i);
    return m?.[1]?.trim().toLowerCase() ?? null;
  };
  const slotA = copulaSlot(a);
  const slotB = copulaSlot(b);
  const slotPrep = (s: string | null) => s?.match(/^(on|at|in|with|for|from|to|by|about)\b/i)?.[1]?.toLowerCase() ?? null;
  const sameSlotFrame = !slotA || !slotB || slotPrep(slotA) === slotPrep(slotB);

  if (sharedTerms.length < 2) {
    // Narrow single-term case: same short "subject is value" frame with a clear conflicting value
    // (e.g. "Plan is Enterprise" vs "Plan is Starter", "owner is Alice" vs "Bob").
    const differentTail = Boolean(tailA && tailB && tailA !== tailB && sameSlotFrame);
    const numDiff = numsA.length > 0 && numsB.length > 0 && numsA.join(",") !== numsB.join(",");
    const codeDiff = codesA.length > 0 && codesB.length > 0 && codesA.join(",") !== codesB.join(",");
    const tightTemplate = nonNumericOverlap(a, b) >= 0.3 || overlap >= 0.3;
    if (sharedTerms.length === 1 && tightTemplate && (differentTail || numDiff || codeDiff || differentDays)) {
      const why = differentTail ? "value/target differs" : codeDiff ? "codes differ" : differentDays ? "day differs" : "numbers differ";
      return {
        ...base,
        candidate: true,
        kind: temporal ? "update" : "contradiction",
        confidence: 0.6,
        reason: `${why} on same subject: ${sharedTerms[0]}`,
      };
    }
    return { ...base, candidate: false, kind: "none", confidence: 0, reason: "too few shared content terms" };
  }

  if (similarity < gate) {
    return {
      ...base,
      candidate: false,
      kind: "none",
      confidence: 0,
      reason: `embedding gate ${similarity.toFixed(2)} < ${gate} (${opts.label ?? "hash-embedding stand-in"})`,
    };
  }

  // Guard: multi-sentence conversational turns, questions, and long chunks share
  // incidental topic words, numbers (e.g. numbered lists 1/2/3/4), negations
  // ("not sure", "haven't had a chance"), and words containing "now" ("know").
  // Only run heuristic contradiction/update suppression on single atomic
  // declarative assertions or near-identical rewrites.
  const focusedPair = (isAtomicStatement(a) && isAtomicStatement(b)) || overlap >= 0.7;
  const focusedNegation = focusedPair;

  // Rule 1: negation polarity differs on a shared topic.
  if ((negA > 0) !== (negB > 0) && focusedNegation) {
    return {
      ...base,
      candidate: true,
      kind: temporal ? "update" : "contradiction",
      confidence: Math.min(0.8, 0.55 + 0.05 * Math.min(sharedTerms.length, 8)),
      reason: `negation polarity differs (${negA} vs ${negB} negations) on ${sharedTerms.length} shared terms`,
    };
  }

  // Rule 2: same preference/usage frame with a different value.
  if (focusedPair && tailA && tailB && tailA !== tailB && sameSlotFrame) {
    const sameFrame = overlap >= 0.3;
    if (sameFrame) {
      const numericValue = /\d/.test(tailA) || /\d/.test(tailB);
      const kind = temporal || numericValue ? "update" : "contradiction";
      return {
        ...base,
        candidate: true,
        kind,
        confidence: Math.min(0.85, 0.5 + overlap * 0.5),
        reason: `same assertion frame, different value ("${tailA}" vs "${tailB}")`,
      };
    }
  }

  // Rule 3: same topic, different numbers/codes/day => likely an update.
  // Require high non-numeric overlap so distinct events that merely share a
  // verb or month ("planted tomatoes on May 1" vs "planted marigolds on May 10")
  // or numbered instruction lists (1/2/3/4/5) are never suppressed.
  if (focusedPair) {
    const topicSim = nonNumericOverlap(a, b);
    const numDiff = numsA.length > 0 && numsB.length > 0 && numsA.length <= 4 && numsB.length <= 4 && numsA.join(",") !== numsB.join(",");
    const codeDiff = codesA.length > 0 && codesB.length > 0 && codesA.join(",") !== codesB.join(",");
    if (topicSim >= 0.55 && (numDiff || codeDiff || differentDays)) {
      const what = numDiff ? "numbers" : codeDiff ? "codes" : "schedule/day";
      const from = numDiff ? numsA.join("/") : codeDiff ? codesA.join("/") : daysA.join("/");
      const to = numDiff ? numsB.join("/") : codeDiff ? codesB.join("/") : daysB.join("/");
      return {
        ...base,
        candidate: true,
        kind: "update",
        confidence: 0.5 + Math.min(0.25, topicSim * 0.25),
        reason: `same topic with different ${what} (${from} vs ${to})`,
      };
    }
  }

  // Rule 4: explicit temporal language plus a shared topic.
  if (focusedPair && temporal && overlap >= 0.25) {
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
