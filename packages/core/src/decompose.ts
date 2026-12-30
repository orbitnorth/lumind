// Query decomposition for multi-hop / multi-session retrieval.
//
// Zero LLM calls by default: deterministic decomposition splits compound
// conjunctions, comparisons, and broad list/count questions into focused
// sub-queries for parallel hybrid retrieval + RRF fusion. Callers may also
// inject an optional async `QueryDecomposer` callback (following the same
// pattern as `ContradictionJudge`).

import { planQuery } from "./evidence.ts";

export type QueryDecomposer = (query: string) => Promise<string[]> | string[];

export type QueryDecomposerLimits = {
  /** Maximum sub-queries returned per pack() call (excluding the main query). Default 3. */
  maxSubQueries?: number;
};

const MAX_DEFAULT_SUB_QUERIES = 3;

const BROAD_LIST_SYNONYMS: { trigger: RegExp; expansions: string[] }[] = [
  {
    trigger: /\b(?:activities|hobbies|pastimes|interests)\b/i,
    expansions: ["hobby class signed up", "weekend trip fun", "sport exercise play"],
  },
  {
    trigger: /\b(?:books?|novels?|reading)\b.*\b(?:read|finished|list)\b|\b(?:read|finished)\b.*\b(?:books?|novels?)\b/i,
    expansions: ["loved reading book", "finished reading novel"],
  },
  {
    trigger: /\b(?:projects?)\b.*\b(?:led|lead|leading|working on|manage|managed)\b/i,
    expansions: ["led team project", "working on project", "launched started project"],
  },
  {
    trigger: /\b(?:events?|gatherings?|programs?)\b/i,
    expansions: ["attended joined event", "participated group program", "volunteered talk speech"],
  },
  {
    trigger: /\b(?:destress|de-stress|relax|unwind|self-care|stress)\b/i,
    expansions: ["relax unwind hobby", "de-stress exercise class", "me-time self-care"],
  },
];

function normalizeKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function extractLeadingSubject(query: string): string | null {
  // Capture capitalized entity names (excluding sentence-start question words)
  const matches = query.match(/\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\b/g) ?? [];
  const skip = /^(?:What|Which|When|Where|Who|Why|How|Did|Does|Have|Has|Can|Could|Would|Will|Should|List|Name|Tell|Show|Give|The|This|That|These|Those)$/;
  const filtered = matches.filter((m) => !skip.test(m.split(/\s+/)[0] ?? ""));
  return filtered[0] ?? null;
}

/**
 * Deterministically split a complex query into bounded, focused sub-queries
 * (excluding the original query itself). Always returns `[]` for simple
 * single-fact queries so latency and ranking stay unchanged.
 */
export function decomposeQuery(query: string, maxSubQueries = MAX_DEFAULT_SUB_QUERIES): string[] {
  const q = (query || "").trim();
  const limit = Math.max(0, Math.min(6, Math.floor(maxSubQueries)));
  if (!q || limit === 0) return [];

  const plan = planQuery(q);
  const qNorm = normalizeKey(q);
  const out: string[] = [];
  const seen = new Set<string>([qNorm]);

  const push = (candidate: string) => {
    const cleaned = candidate.replace(/\s+/g, " ").trim();
    if (cleaned.length < 4 || cleaned.length > 160) return;
    const key = normalizeKey(cleaned);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };

  // 1. Multi-aspect queries already parsed by planQuery() (comparisons, "X or Y",
  //    "between X and Y", quoted spans, multi-word capitalized names).
  if (plan.aspects.length >= 2) {
    const stop = new Set(["what","which","when","where","who","why","how","did","does","have","has","had","can","could","would","will","should","many","much","been","being","with","from","that","this","they","them","their","your","about","into","than","then","also","some","most","more","less","very","just","over","under","currently","recently","am","is","are","was","were"]);
    for (const aspect of plan.aspects) {
      if (out.length >= limit) break;
      const phrase = (aspect.raw || aspect.terms.join(" ")).trim();
      const toks = normalizeKey(phrase).split(" ").filter(Boolean);
      const content = toks.filter((t) => t.length >= 4 && !stop.has(t));
      const hasCapitalizedEntity = /[A-Z][a-z]{2,}/.test(phrase);
      // Skip dangling fragments like "led", "am currently leading" (1 weak content token, no entity).
      if (content.length < 1) continue;
      if (content.length < 2 && !hasCapitalizedEntity) continue;
      push(phrase);
    }
  }

  // 2. Compound verb/noun conjunction inside a single question
  //    ("What projects have I led or am currently leading?", "pick up or return").
  const conjSplit = q
    .replace(/\?+$/, "")
    .split(/\s+(?:and also|as well as|and|or)\s+/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 6);
  if (out.length < limit && conjSplit.length >= 2 && conjSplit.length <= 3) {
    const subj = extractLeadingSubject(q);
    const stop = new Set(["what","which","when","where","who","why","how","did","does","have","has","had","can","could","would","will","should","many","much","been","being","with","from","that","this","they","them","their","your","about","into","than","then","also","some","most","more","less","very","just","over","under","currently","recently"]);
    const qTokens = normalizeKey(q).split(" ").filter((t) => t.length >= 4 && !stop.has(t));
    for (const part of conjSplit) {
      if (out.length >= limit) break;
      const partNorm = normalizeKey(part);
      const partTokens = partNorm.split(" ").filter(Boolean);
      if (partTokens.length < 2) continue;
      // Require the fragment to carry anchor content tokens from the original query,
      // otherwise it's a dangling verb fragment (e.g. "am currently leading?") that pollutes retrieval.
      const sharedAnchors = partTokens.filter((t) => t.length >= 4 && !stop.has(t) && qTokens.includes(t));
      if (sharedAnchors.length === 0) continue;
      // A single shared anchor is often a dangling tail ("am currently leading" shares only "leading");
      // require >=2 shared anchors, or 1 anchor plus a named subject present in the fragment.
      const hasSubject = subj ? part.toLowerCase().includes(subj.toLowerCase()) : false;
      if (sharedAnchors.length < 2 && !hasSubject) continue;
      if (subj && !part.toLowerCase().includes(subj.toLowerCase())) {
        push(`${subj} ${part}`);
      } else {
        push(part);
      }
    }
  }

  // 3. Broad category / list / count expansions for multi-session recall.
  //    Keep subject name when present so cross-person conversations stay scoped.
  if (out.length < limit && (plan.wantsCount || /\b(?:what|which|list|name)\b/i.test(q))) {
    const subj = extractLeadingSubject(q);
    for (const entry of BROAD_LIST_SYNONYMS) {
      if (!entry.trigger.test(q)) continue;
      for (const exp of entry.expansions) {
        if (out.length >= limit) break;
        push(subj ? `${subj} ${exp}` : exp);
      }
      break;
    }
  }

  return out.slice(0, limit);
}

/**
 * Clean and deduplicate sub-queries returned by an injected LLM decomposer.
 */
export function sanitizeSubQueries(
  originalQuery: string,
  raw: unknown,
  maxSubQueries = MAX_DEFAULT_SUB_QUERIES,
): string[] {
  if (!Array.isArray(raw)) return [];
  const limit = Math.max(0, Math.min(6, Math.floor(maxSubQueries)));
  const seen = new Set<string>([normalizeKey(originalQuery)]);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/^[-*•\d.)\s]+/, "").trim();
    if (cleaned.length < 4 || cleaned.length > 200) continue;
    const key = normalizeKey(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= limit) break;
  }
  return out;
}
