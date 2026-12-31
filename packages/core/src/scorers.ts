// Scorers: duplicate detection, PII scan, composite quality.
//
// Thresholds come from FINDINGS.md E3 (synthetic corpus):
// - MinHash at 0.5 had the best F1 (0.776), but dedupe never auto-merges; we
//   flag a review item at a slightly stricter 0.7 default.
// - Embedding similarity at 0.8 collapsed to 0.018 precision because template
//   records dominate; 0.95 matched the cascade. Default here is 0.95.
// These are heuristics tuned on synthetic data, not calibrated probabilities.

import type { MemoryScores } from "./types.ts";
import { cosine, embed, jaccardEstimate, minhashSignature } from "./text.ts";

export type DuplicateCheck = {
  isDuplicate: boolean;
  method: "exact" | "minhash" | "embedding" | "none";
  score: number;
  reason: string;
};

export const DEDUPE_DEFAULTS = {
  minhashThreshold: 0.7,
  embeddingThreshold: 0.95,
} as const;

export function checkExactDuplicate(hashA: string, hashB: string): DuplicateCheck {
  const same = hashA === hashB;
  return {
    isDuplicate: same,
    method: same ? "exact" : "none",
    score: same ? 1 : 0,
    reason: same ? "identical content hash" : "different content hash",
  };
}

export function minhashSimilarity(a: string, b: string, numHashes = 64): number {
  return jaccardEstimate(minhashSignature(a, numHashes), minhashSignature(b, numHashes));
}

export function embeddingSimilarity(a: string, b: string): number {
  return cosine(embed(a), embed(b));
}

export function checkNearDuplicate(
  a: string,
  b: string,
  opts: { minhashThreshold?: number; embeddingThreshold?: number; similarity?: (a: string, b: string) => number; label?: string } = {},
): DuplicateCheck {
  const mhThreshold = opts.minhashThreshold ?? DEDUPE_DEFAULTS.minhashThreshold;
  const emThreshold = opts.embeddingThreshold ?? DEDUPE_DEFAULTS.embeddingThreshold;
  const similarity = opts.similarity ?? embeddingSimilarity;
  const label = opts.label ?? "hash-embedding";

  // Fast pre-check: 3-gram Jaccard cannot reach mhThreshold when unigram sets
  // barely overlap or lengths differ sharply. Avoid computing expensive 64-hash
  // MinHash signatures on obviously unrelated peers.
  const em = similarity(a, b);
  if (em >= emThreshold) {
    return { isDuplicate: true, method: "embedding", score: em, reason: `${label} cosine ${em.toFixed(3)} >= ${emThreshold}` };
  }
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (maxLen > 0 && minLen / maxLen < mhThreshold * 0.5 && em < 0.5) {
    return { isDuplicate: false, method: "none", score: em, reason: `no duplicate at cosine ${em.toFixed(3)}` };
  }
  const wa = a.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const wb = b.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (wa.length > 0 && wb.length > 0) {
    const sb = new Set(wb);
    let inter = 0;
    const sa = new Set(wa);
    for (const w of sa) if (sb.has(w)) inter++;
    const union = sa.size + sb.size - inter;
    if (union > 0 && inter / union < mhThreshold * 0.5) {
      return { isDuplicate: false, method: "none", score: em, reason: `no duplicate at word Jaccard ${(inter / union).toFixed(2)} / cosine ${em.toFixed(3)}` };
    }
  }

  const mh = minhashSimilarity(a, b);
  if (mh >= mhThreshold) {
    return { isDuplicate: true, method: "minhash", score: mh, reason: `MinHash Jaccard ${mh.toFixed(2)} >= ${mhThreshold}` };
  }
  return { isDuplicate: false, method: "none", score: Math.max(mh, em), reason: `no duplicate at MinHash ${mh.toFixed(2)} / cosine ${em.toFixed(3)}` };
}

export function checkDuplicateCascade(
  a: string,
  b: string,
  exactHashEqual: boolean,
  method: "exact" | "minhash" | "embedding" | "cascade" | "off" = "cascade",
  opts: { similarity?: (a: string, b: string) => number; label?: string } = {},
): DuplicateCheck {
  if (method === "off") return { isDuplicate: false, method: "none", score: 0, reason: "dedupe disabled" };
  if (exactHashEqual) return checkExactDuplicate("same", "same");
  if (method === "exact") return checkExactDuplicate("different", "same");
  if (method === "minhash") {
    const mh = minhashSimilarity(a, b);
    return { isDuplicate: mh >= DEDUPE_DEFAULTS.minhashThreshold, method: "minhash", score: mh, reason: `MinHash Jaccard ${mh.toFixed(2)}` };
  }
  if (method === "embedding") {
    const em = (opts.similarity ?? embeddingSimilarity)(a, b);
    return { isDuplicate: em >= DEDUPE_DEFAULTS.embeddingThreshold, method: "embedding", score: em, reason: `${opts.label ?? "hash-embedding"} cosine ${em.toFixed(3)}` };
  }
  return checkNearDuplicate(a, b, opts);
}

// --- PII scan -------------------------------------------------------------

export type PiiMatch = { type: string; value: string; start: number; end: number };

// Ordered most-specific first so a card number is not also counted as a phone.
const PII_PATTERNS: { type: string; re: RegExp }[] = [
  { type: "api_key", re: /\b(?:sk|pk|api)[-_][A-Za-z0-9]{12,}\b/g },
  { type: "email", re: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g },
  { type: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { type: "card", re: /\b(?:\d[ -]?){13,16}\b/g },
  { type: "phone", re: /\b\+?\d[\d ()-]{8,}\d\b/g },
];

export function scanPii(text: string): PiiMatch[] {
  const matches: PiiMatch[] = [];
  const claimed: { start: number; end: number }[] = [];
  for (const { type, re } of PII_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (m.index === undefined) continue;
      const start = m.index;
      const end = start + m[0].length;
      if (type === "phone") {
        // Never mask ISO/calendar dates (e.g. "2023-05-07" has 8 digits and 10 chars)
        // or short numeric ranges as phone numbers. Real phone numbers carry >= 10 digits.
        const val = m[0];
        if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?)?$/.test(val)) continue;
        if (/^\d{1,2}-\d{1,2}-\d{4}$/.test(val)) continue;
        if (val.replace(/\D/g, "").length < 10) continue;
      }
      if (claimed.some((c) => start < c.end && end > c.start)) continue;
      claimed.push({ start, end });
      matches.push({ type, value: m[0], start, end });
    }
  }
  return matches.sort((a, b) => a.start - b.start);
}

export function redactPii(text: string): { text: string; matches: PiiMatch[] } {
  const matches = scanPii(text);
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    out += text.slice(cursor, m.start) + `[redacted:${m.type}]`;
    cursor = m.end;
  }
  out += text.slice(cursor);
  return { text: out, matches };
}

// --- Composite quality ----------------------------------------------------

export function qualityScore(s: Omit<MemoryScores, "quality">): number {
  const penalty =
    0.3 * s.duplicate +
    0.3 * s.contradiction +
    0.15 * s.staleness +
    0.15 * s.pii +
    0.1 * s.missingSource;
  return Math.max(0, Math.min(1, 1 - penalty));
}
