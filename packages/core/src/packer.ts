// Quota-first, placement-aware, evidence-block context packer.
//
// FINDINGS.md E5: quota sections never dropped the needle (1.00 at every
// budget) while plain top-k dropped it half the time at 1k, and middle
// placement is the worst position (0.511 vs 0.800 at the start). So sections
// get budget first, the leftover is relevance-filled, and the default
// placement is "sandwich" (best items at both ends).
//
// Every decision is recorded: included items carry a reason, excluded items
// carry a reason category and a human-readable detail.
//
// v2 improvements:
// - Uses deterministic stopword-free query planning (evidence.ts) instead of
//   noisy regex lexical boosts that promoted unrelated chunks.
// - Guarantees per-side coverage for multi-aspect/comparison queries BEFORE
//   recent/fill sections consume budget, and protects covered sides from trim.
// - Renders compact evidence headers with passage/chunk, normalized session
//   date, speaker role (when present), and resolved relative dates so
//   downstream reasoning has temporal anchors without wasting tokens.
// - Incremental token accounting during selection (1 exact final count + trim
//   if needed), eliminating O(N^2) full-context BPE re-tokenization.

import type {
  CostModel,
  ExcludedItem,
  Manifest,
  Memory,
  PackedContext,
  PackedItem,
  Placement,
  SectionQuota,
} from "./types.ts";
import { round } from "./text.ts";
import { defaultTokenizer, type Tokenizer } from "./tokenizer.ts";
import { HASH_EMBEDDING_DIMS, HASH_EMBEDDING_MODEL_ID, hashEmbed } from "./embeddings.ts";
import {
  answerStyleSystemPrompt,
  composeEvidence,
  resolveAnswerStyle,
  type AnswerStyle,
  type ComposableBlock,
  type ComposedEvidence,
} from "./compose.ts";
import {
  aspectMatchScore,
  extractKeySentences,
  isAspectCovered,
  parseReferenceDate,
  planQuery,
  termMatchesText,
  type QueryAspect,
  type ResolvedDateRef,
} from "./evidence.ts";

import { computeCost } from "./manifest.ts";

export type PackCandidate = {
  memory: Memory;
  score: number;
  bm25: number;
  vector: number;
  rank: number;
};

export type PackInput = {
  requestId: string;
  query: string;
  budgetTokens: number;
  candidates: PackCandidate[];
  pinned: Memory[];
  recent: Memory[];
  sections: SectionQuota[];
  placement: Placement;
  suppressed: Map<string, { byId: string; reason: string }>;
  retrieval: Manifest["retrieval"];
  costModel: CostModel;
  outputTokens: number;
  adapter: { enabled: boolean; hits: number };
  suppressContradictions: boolean;
  dedupeAtPack: boolean;
  /** Token counter for every budget/manifest number. Defaults to real BPE. */
  tokenizer?: Tokenizer;
  /** Precomputed content vectors by memory id (from the SDK's embedding provider). */
  vectors?: Map<string, Float64Array>;
  /** Embedding provenance recorded in the manifest. */
  embedding?: Manifest["embedding"];
  /** Optional chronological ordering hint for temporal queries (only used when caller did not force start/end/sandwich). */
  chronological?: boolean;
  /** Emit a compact deterministic Key Facts digest above raw evidence blocks (only when budget >= 400 and not forced by placement test). */
  includeKeyFacts?: boolean;
  /** Optional downstream answer style ("auto" infers from query). */
  answerStyle?: AnswerStyle;
};

type Selected = {
  memory: Memory;
  section: string;
  score: number;
  rank: number;
  tokens: number;
  reason: string;
  line: string;
  /** True when this item is the sole/reserved evidence for a query aspect. */
  protectedCoverage: boolean;
};

const PACK_DUPLICATE_THRESHOLD = 0.98;
const DURATION_RE = /\b\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes)\b/i;
const DATE_HINT_RE = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})\b/i;

export function defaultSections(): SectionQuota[] {
  return [
    { name: "pinned", share: 0.1, filter: { pinned: true } },
    { name: "relevant", share: 0.7 },
    { name: "recent", share: 0.2 },
  ];
}

function normalizeSections(sections: SectionQuota[]): SectionQuota[] {
  const total = sections.reduce((sum, s) => sum + Math.max(0, s.share), 0);
  if (total <= 0) return defaultSections();
  return sections.map((s) => ({ ...s, share: Math.max(0, s.share) / total }));
}

function sessionDateOf(memory: Memory): string | null {
  const meta = (memory.metadata ?? {}) as Record<string, unknown>;
  const raw =
    (typeof meta.sessionDate === "string" && meta.sessionDate) ||
    (typeof meta.timestamp === "string" && meta.timestamp) ||
    null;
  if (raw) {
    const parsed = parseReferenceDate(raw);
    if (parsed) return parsed.toISOString().slice(0, 10);
    return raw.slice(0, 10);
  }
  return null;
}

function sortTimestampOf(memory: Memory): number {
  const meta = (memory.metadata ?? {}) as Record<string, unknown>;
  const raw =
    (typeof meta.sessionDate === "string" && meta.sessionDate) ||
    (typeof meta.timestamp === "string" && meta.timestamp) ||
    memory.validAt ||
    memory.createdAt;
  const parsed = parseReferenceDate(raw);
  return parsed ? parsed.getTime() : 0;
}

const SIGN_OFF_CLAUSE_RE = /^(?:(?:yep|yeah|yes|yup|sure|oh|aww+|haha+|hehe+|lol|ok(?:ay)?|alright|cool|nice|awesome|great|well|and)\s+)*(?:hey|hi|hello|yo|bye|goodbye|ttyl|gtg|later|see (?:ya|you)(?: around| soon| later)?|take care|have a (?:good|great|nice) (?:one|day|night|weekend)|have fun|thanks?(?: a lot| so much)?|thank you|you(?:'re| are) welcome|you too|same(?: here)?|no problem|np|got it|will do|sounds? (?:good|great)|i(?:'ll| will) let you know|keep in touch|talk (?:soon|later)|right|me too|bye for now|good luck|congrats|yep|yeah|yes|yup|sure thing|haha+|hehe+|lol|oh|wow|cool|nice|awesome|great|ok(?:ay)?)(?:\s+(?:[a-z]{2,15}))?[!.,?;\s]*$/i;

const TEMPORAL_CLOSER_RE = /\b(?:tomorrow|tonight|yesterday|today|ago|next\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|last\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;

function isLowValueSignoff(content: string): boolean {
  const body = content.replace(/^[A-Z][a-zA-Z'_-]{0,20}:\s*/, "").trim();
  if (!body || body.length > 72) return false;
  if (/\d/.test(body) || /\?/.test(body)) return false;
  // Factual closers ("See you tomorrow!") carry temporal information — never drop as pure sign-off.
  if (TEMPORAL_CLOSER_RE.test(body)) return false;
  if (/\$\s?\d|\b\d{1,2}:\d{2}\b/.test(body)) return false;
  const parts = body.split(/(?:[.!;,]+|\s+\band\b\s+)/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return true;
  return parts.every((p) => SIGN_OFF_CLAUSE_RE.test(p));
}

function formatResolvedDate(raw: string, date: string): string {
  const r = raw.toLowerCase().trim();
  if ((r === "last month" || r === "next month") && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return `"${raw}"=${date.slice(0, 7)} (month)`;
  }
  if ((r === "last year" || r === "next year") && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return `"${raw}"=${date.slice(0, 4)} (year)`;
  }
  return `"${raw}"=${date}`;
}

function resolvedNoteOf(memory: Memory): string {
  const sig = (memory.metadata as { signals?: { resolvedRefs?: ResolvedDateRef[] } } | undefined)?.signals;
  const refs = sig?.resolvedRefs;
  if (!Array.isArray(refs) || refs.length === 0) return "";
  const compact = refs.slice(0, 4).map((r) => formatResolvedDate(r.raw, r.date)).join(", ");
  return compact ? ` [resolved: ${compact}]` : "";
}

function headerTagsOf(memory: Memory): string {
  const meta = (memory.metadata ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  const loc: string[] = [];
  if (typeof meta.passage === "number" || typeof meta.passage === "string") loc.push(`p${String(meta.passage)}`);
  if (typeof meta.chunkIndex === "number") {
    const total = typeof meta.totalChunks === "number" ? `/${meta.totalChunks}` : "";
    loc.push(`c${meta.chunkIndex + 1}${total}`);
  }
  if (loc.length > 0) parts.push(loc.join(" "));
  const date = sessionDateOf(memory);
  if (date) parts.push(date);
  if (typeof meta.role === "string" && (meta.role === "user" || meta.role === "assistant" || meta.role === "tool")) {
    parts.push(meta.role);
  }
  if (meta.observation === true) parts.push("obs");
  else if (meta.distilled === true) parts.push("fact");
  return parts.length > 0 ? ` (${parts.join(" | ")})` : "";
}

function lineOf(memory: Memory, section: string, includeResolvedDates = true): string {
  const tag = headerTagsOf(memory);
  const note = includeResolvedDates ? resolvedNoteOf(memory) : "";
  return `[${section}]${tag} ${memory.content}${note}`;
}

function preview(text: string, n = 72): string {
  return text.length <= n ? text : `${text.slice(0, n - 1)}…`;
}

function dot(a: Float64Array, b: Float64Array): number {
  let d = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) d += (a[i] as number) * (b[i] as number);
  return d;
}

// Upper bound for rewriting `[section]` -> `[E99|section]` + `\n`.
// Post-placement recount trims strictly if needed, so keeping this tight avoids
// wasting ~100 real tokens per pack across 20+ items.
const RENDER_OVERHEAD_RESERVE = 2;

export function packContext(input: PackInput): PackedContext {
  const budget = Math.max(1, Math.floor(input.budgetTokens));
  const tokenizer = input.tokenizer ?? defaultTokenizer();
  const sections = normalizeSections(input.sections);
  const excluded = new Map<string, ExcludedItem>();
  const seen = new Set<string>();
  const selected: Selected[] = [];
  const selectedVectors: { memory: Memory; vec: Float64Array }[] = [];
  // Incremental token budget estimate (exact final count is verified after placement).
  let usedApprox = 0;
  let lineCount = 0;

  const plan = planQuery(input.query);
  const aspects = plan.aspects;
  const includeResolvedDates = plan.wantsTime || plan.wantsComparison;
  const asksAboutAssistant = /\b(?:you (?:suggest|recommend|advise|mention|say|said|tell|told|give|gave|list|listed)|recommended|suggested)\b/i.test(input.query);
  const isFirstPersonQuery =
    !asksAboutAssistant &&
    /\b(?:i|i'm|i've|i'd|i'll|my|me)\b/i.test(input.query);

  const vectorFor = (memory: Memory): Float64Array =>
    input.vectors?.get(memory.id) ?? hashEmbed(memory.content, HASH_EMBEDDING_DIMS);

  const sectionUsed = new Map<string, number>();
  for (const s of sections) sectionUsed.set(s.name, 0);

  const exclude = (memoryId: string, reason: ExcludedItem["reason"], detail: string): void => {
    if (!excluded.has(memoryId)) excluded.set(memoryId, { memoryId, reason, detail });
  };

  const candidateById = new Map(input.candidates.map((c) => [c.memory.id, c]));
  const pool = new Map<string, Memory>();
  for (const c of input.candidates) pool.set(c.memory.id, c.memory);
  for (const m of input.pinned) pool.set(m.id, m);
  for (const m of input.recent) pool.set(m.id, m);

  const rankOf = (id: string): number => candidateById.get(id)?.rank ?? Number.MAX_SAFE_INTEGER;
  const scoreOf = (id: string): number => candidateById.get(id)?.score ?? 0;

  const recentlySorted = [...input.recent].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const pinnedSorted = [...input.pinned].sort(
    (a, b) => b.importance - a.importance || b.createdAt.localeCompare(a.createdAt),
  );

  // Precompute lower-cased searchable text (content + extracted signal values) once per candidate.
  const searchTextById = new Map<string, string>();
  const searchTextFor = (memory: Memory): string => {
    const cached = searchTextById.get(memory.id);
    if (cached !== undefined) return cached;
    const sig = (memory.metadata as { signals?: { normalizedDates?: string[]; dates?: string[]; entities?: string[]; durations?: string[] } } | undefined)?.signals;
    const extra = sig
      ? ` ${[...(sig.normalizedDates ?? []), ...(sig.dates ?? []), ...(sig.entities ?? []), ...(sig.durations ?? [])].join(" ")}`
      : "";
    const text = (memory.content + extra).toLowerCase();
    searchTextById.set(memory.id, text);
    return text;
  };

  // Calibrated relevance boost:
  // - Rewards actual stopword-free query term overlap (up to +0.18).
  // - Only adds temporal/duration evidence bonus (up to +0.08) when the memory
  //   ALREADY matches at least one core query term — preventing unrelated noisy
  //   chunks full of dates/durations from crowding out the true evidence.
  const termBonusById = new Map<string, number>();
  for (const c of input.candidates) {
    const lower = searchTextFor(c.memory);
    let termHits = 0;
    for (const term of plan.coreTerms) {
      if (termMatchesText(lower, term)) termHits++;
    }
    const termFrac = plan.coreTerms.length > 0 ? termHits / plan.coreTerms.length : 0;
    let bonus = 0.18 * termFrac;

    if (termHits > 0 && plan.numbers.length > 0) {
      let numHits = 0;
      for (const n of plan.numbers) if (lower.includes(n)) numHits++;
      bonus += Math.min(0.06, numHits * 0.03);
    }

    if (termHits > 0 && plan.wantsTime) {
      const hasDur = DURATION_RE.test(lower);
      const hasDate = DATE_HINT_RE.test(lower) || sessionDateOf(c.memory) !== null;
      if (hasDur) bonus += 0.05;
      if (hasDate) bonus += 0.03;
    }

    // Rescue strong dense-vector matches (e.g. synonym/category overlap) that got
    // zero or near-zero bm25 (matching only a common/frequent token like a speaker
    // name or generic word) so they are not buried behind mediocre keyword hits.
    if (c.bm25 < 1.0 && c.vector >= 0.35) {
      bonus += Math.min(0.18, (c.vector - 0.3) * 0.72);
    }

    termBonusById.set(c.memory.id, bonus);
  }

  // Track which candidates best match each aspect (computed once, O(candidates * aspects)).
  const aspectScoresById = new Map<string, number[]>();
  if (aspects.length > 0) {
    for (const c of input.candidates) {
      const lower = searchTextFor(c.memory);
      aspectScoresById.set(c.memory.id, aspects.map((a) => aspectMatchScore(lower, a)));
    }
  }

  const combinedScoreOf = (c: PackCandidate): number => c.score + (termBonusById.get(c.memory.id) ?? 0);

  // Estimate memory token length cheaply (chars / 4) for knapsack density bias
  // so concise high-signal facts are not starved by verbose filler essays.
  const estTokensOf = (m: Memory): number => Math.max(8, Math.ceil(m.content.length / 4));
  const sessionKeyOf = (m: Memory): string | null => {
    const p = m.metadata?.chunkParent;
    if (typeof p === "string" && p.length > 0) return p;
    if (typeof m.metadata?.passage === "number" || typeof m.metadata?.passage === "string") {
      return `p:${String(m.metadata.passage)}`;
    }
    return null;
  };
  const isChatTurn = (m: Memory): boolean =>
    m.metadata?.role === "user" || m.metadata?.role === "assistant" || m.metadata?.role === "tool";

  // Greedy MMR + aspect-coverage + session-diversity + knapsack-density ordering.
  const candidateVectors = input.candidates.map((c) => vectorFor(c.memory));
  const combinedScores = input.candidates.map((c) => combinedScoreOf(c));
  const estTokensList = input.candidates.map((c) => estTokensOf(c.memory));
  const sessionKeys = input.candidates.map((c) => sessionKeyOf(c.memory));
  const hasMultipleSessions = new Set(sessionKeys.filter((k): k is string => k !== null)).size > 1;
  const pickedPerSession = new Map<string, number>();
  const usedIdx = new Uint8Array(input.candidates.length);
  const ordered: PackCandidate[] = [];
  const orderedVecs: Float64Array[] = [];
  const coveredAspects = new Set<number>();

  // Cap MMR re-ranking to top 120 candidates for latency; append the rest in score order.
  const mmrLimit = Math.min(input.candidates.length, 120);
  for (let step = 0; step < mmrLimit; step++) {
    let bestIdx = -1;
    let bestVal = -Infinity;
    const windowStart = Math.max(0, orderedVecs.length - 10);
    for (let i = 0; i < input.candidates.length; i++) {
      if (usedIdx[i]) continue;
      const c = input.candidates[i] as PackCandidate;
      const rel = combinedScores[i] as number;
      let maxSim = 0;
      const cv = candidateVectors[i] as Float64Array;
      for (let j = windowStart; j < orderedVecs.length; j++) {
        const sim = dot(cv, orderedVecs[j] as Float64Array);
        if (sim > maxSim) maxSim = sim;
      }
      let covBonus = 0;
      if (aspects.length > 1) {
        const scores = aspectScoresById.get(c.memory.id);
        if (scores) {
          for (let ai = 0; ai < aspects.length; ai++) {
            if (coveredAspects.has(ai)) continue;
            if ((scores[ai] as number) >= 0.5) covBonus += 0.14 * (scores[ai] as number);
          }
        }
      }
      // Mild knapsack density preference: only rewards concise items that already
      // have meaningful relevance, so short irrelevant noise never gets promoted.
      const densityBonus = rel > 0.25 ? 0.12 * (1 - Math.min(1, (estTokensList[i] as number) / 420)) : 0;
      // First-person episodic queries about the user ("How many X have I...",
      // "What did I buy...") prioritize the user's own turns over verbose
      // assistant filler essays when chat role metadata is present.
      const roleBonus =
        isFirstPersonQuery && c.memory.metadata?.role === "user"
          ? 0.22
          : 0;
      // Diminishing returns per session/passage so multi-session evidence spans
      // all relevant sessions instead of exhausting the budget inside session 0.
      const sk = sessionKeys[i];
      const spStep = plan.wantsCount ? 0.08 : 0.06;
      const spCap = plan.wantsCount ? 0.24 : 0.18;
      const sessionPenalty =
        hasMultipleSessions && sk !== null
          ? Math.min(spCap, (pickedPerSession.get(sk) ?? 0) * spStep)
          : 0;
      const val = rel + densityBonus + roleBonus - 0.18 * maxSim - sessionPenalty + covBonus;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    usedIdx[bestIdx] = 1;
    const picked = input.candidates[bestIdx] as PackCandidate;
    ordered.push(picked);
    orderedVecs.push(candidateVectors[bestIdx] as Float64Array);
    const psk = sessionKeys[bestIdx];
    if (psk !== null) pickedPerSession.set(psk, (pickedPerSession.get(psk) ?? 0) + 1);
    if (aspects.length > 1) {
      const lower = searchTextFor(picked.memory);
      for (let ai = 0; ai < aspects.length; ai++) {
        if (!coveredAspects.has(ai) && isAspectCovered(lower, aspects[ai] as QueryAspect)) {
          coveredAspects.add(ai);
        }
      }
    }
  }
  for (let i = 0; i < input.candidates.length; i++) {
    if (!usedIdx[i]) ordered.push(input.candidates[i] as PackCandidate);
  }
  const candidatesSorted = ordered;

  const listFor = (section: SectionQuota): Memory[] => {
    if (section.filter?.pinned) return pinnedSorted;
    if (section.name === "recent") return recentlySorted;
    if (section.filter?.kind) {
      const kind = section.filter.kind;
      return [...pool.values()]
        .filter((m) => m.kind === kind)
        .sort((a, b) => scoreOf(b.id) - scoreOf(a.id) || a.id.localeCompare(b.id));
    }
    return candidatesSorted.map((c) => c.memory);
  };

  const tokenCostWithReserve = (line: string): number =>
    tokenizer.count(line) + RENDER_OVERHEAD_RESERVE + (lineCount > 0 ? 1 : 0);

  const truncateToFit = (
    memory: Memory,
    section: string,
    capLeft: number | null,
  ): { line: string; tokens: number; deltaUsed: number } | null => {
    const tag = headerTagsOf(memory);
    const note = includeResolvedDates ? resolvedNoteOf(memory) : "";
    const prefix = `[${section}]${tag} `;
    const marker = " ...[truncated]";
    const overhead = tokenizer.count(prefix + marker + note) + RENDER_OVERHEAD_RESERVE + (lineCount > 0 ? 1 : 0);
    const room = Math.max(0, Math.min(capLeft ?? budget, budget - usedApprox) - overhead);
    if (room <= 20) return null;

    // Pick a window that best matches stopword-free query terms + aspect terms.
    const content = memory.content;
    const windowTerms = [...new Set([...plan.coreTerms, ...aspects.flatMap((a) => a.terms)])];
    let start = 0;
    if (windowTerms.length > 0 && content.length > 400) {
      const lower = content.toLowerCase();
      const weight = (w: string) => (/\d/.test(w) ? 4 : w.length > 5 ? 2 : 1);
      const scoreWindow = (win: string) => {
        let s = 0;
        for (const w of windowTerms) if (termMatchesText(win, w)) s += weight(w);
        if (plan.wantsTime || plan.wantsCount) {
          if (DURATION_RE.test(win)) s += 3;
          if (DATE_HINT_RE.test(win)) s += 2;
        }
        return s;
      };
      let bestPos = 0;
      let bestScore = -1;
      const winLen = Math.min(content.length, Math.max(400, room * 4));
      const step = Math.max(100, Math.floor(content.length / 30));
      for (let pos = 0; pos < content.length; pos += step) {
        const sc = scoreWindow(lower.slice(pos, pos + winLen));
        if (sc > bestScore) { bestScore = sc; bestPos = pos; }
      }
      // Check exact occurrences of rare/long query terms.
      for (const w of windowTerms) {
        if (weight(w) < 2) continue;
        let from = 0;
        let checked = 0;
        while (checked < 5) {
          const idx = lower.indexOf(w, from);
          if (idx < 0) break;
          checked++;
          const pos = Math.max(0, idx - Math.floor(winLen * 0.25));
          const sc = scoreWindow(lower.slice(pos, pos + winLen));
          if (sc > bestScore) { bestScore = sc; bestPos = pos; }
          from = idx + w.length;
        }
      }
      start = bestPos;
    }

    // Approximate max chars from available token budget, then refine with 1-3 checks (no full-context re-count!).
    const targetTokens = Math.max(16, Math.min(capLeft ?? budget, budget - usedApprox) - (RENDER_OVERHEAD_RESERVE + (lineCount > 0 ? 1 : 0)));
    let charLen = Math.min(content.length - start, Math.max(80, Math.floor(room * 4.2)));
    let lo = 0;
    let hi = Math.min(content.length - start, Math.max(charLen, Math.floor(room * 6)));
    let best: { line: string; tokens: number; deltaUsed: number } | null = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const slice = (start > 0 ? "…" : "") + content.slice(start, start + mid).trimEnd() + marker + note;
      const candidate = prefix + slice;
      const tokens = tokenizer.count(candidate);
      const capOk = capLeft === null || tokens <= capLeft;
      if (capOk && tokens <= targetTokens) {
        best = { line: candidate, tokens, deltaUsed: tokens + RENDER_OVERHEAD_RESERVE + (lineCount > 0 ? 1 : 0) };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (!best && start > 0) {
      let lo2 = 0;
      let hi2 = Math.min(content.length, Math.max(80, Math.floor(room * 6)));
      while (lo2 <= hi2) {
        const mid = Math.floor((lo2 + hi2) / 2);
        const candidate = prefix + content.slice(0, mid).trimEnd() + marker + note;
        const tokens = tokenizer.count(candidate);
        const capOk = capLeft === null || tokens <= capLeft;
        if (capOk && tokens <= targetTokens) {
          best = { line: candidate, tokens, deltaUsed: tokens + RENDER_OVERHEAD_RESERVE + (lineCount > 0 ? 1 : 0) };
          lo2 = mid + 1;
        } else {
          hi2 = mid - 1;
        }
      }
    }
    return best;
  };

  // Parent/child dedupe: when distilled child fact(s) are already packed for a
  // raw parent turn, skip packing that raw parent so we never spend ~35-40% of
  // the token budget on duplicate raw+distilled pairs.
  const coveredParentIds = new Set<string>();
  const parentIdOf = (m: Memory): string | null => {
    const df = (m as { derivedFrom?: string | null }).derivedFrom;
    if (typeof df === "string" && df.length > 0) return df;
    const mdf = m.metadata?.derivedFrom;
    return typeof mdf === "string" && mdf.length > 0 ? mdf : null;
  };
  const dropRawParentIfCovered = (parentId: string): void => {
    const idx = selected.findIndex((s) => s.memory.id === parentId && !s.protectedCoverage && s.section !== "pinned");
    if (idx < 0) return;
    const [removed] = selected.splice(idx, 1);
    if (!removed) return;
    usedApprox = Math.max(0, usedApprox - (removed.tokens + RENDER_OVERHEAD_RESERVE + 1));
    lineCount = Math.max(0, lineCount - 1);
    sectionUsed.set(removed.section, Math.max(0, (sectionUsed.get(removed.section) ?? 0) - removed.tokens));
    seen.delete(removed.memory.id);
    const vi = selectedVectors.findIndex((entry) => entry.memory.id === parentId);
    if (vi >= 0) selectedVectors.splice(vi, 1);
    exclude(removed.memory.id, "duplicate", "superseded in pack by distilled child fact(s)");
  };

  // Returns the tokens added, or 0 when the item was not selected.
  const asksSignoff = /\b(?:bye|goodbye|ttyl|sign[- ]?off|farewell|thank)\b/i.test(input.query);
  const trySelect = (
    memory: Memory,
    section: string,
    capLeft: number | null,
    reason: string,
    protectedCoverage = false,
  ): number => {
    if (seen.has(memory.id)) return 0;
    const bodyLower = memory.content.replace(/^[A-Z][a-zA-Z'_-]{0,20}:\s*/, "").toLowerCase();
    const matchesCoreTerm = plan.coreTerms.some((t) => termMatchesText(bodyLower, t));
    if (!section.startsWith("pinned") && !protectedCoverage && !asksSignoff && !matchesCoreTerm && isLowValueSignoff(memory.content)) {
      exclude(memory.id, "duplicate", "low-information chat sign-off or acknowledgment");
      return 0;
    }
    if (input.dedupeAtPack && !section.startsWith("pinned") && !protectedCoverage && coveredParentIds.has(memory.id)) {
      exclude(memory.id, "duplicate", "superseded in pack by distilled child fact(s)");
      return 0;
    }
    if (!section.startsWith("pinned") && input.suppressContradictions) {
      const sup = input.suppressed.get(memory.id);
      if (sup) {
        exclude(memory.id, "contradiction", `suppressed by newer ${sup.byId}: ${sup.reason}`);
        return 0;
      }
    }
    let line = lineOf(memory, section, includeResolvedDates);
    let tokens = tokenizer.count(line);
    let deltaUsed = tokens + RENDER_OVERHEAD_RESERVE + (lineCount > 0 ? 1 : 0);
    let wasTruncated = false;

    const overCap = capLeft !== null && tokens > capLeft;
    const overTotal = usedApprox + deltaUsed > budget;
    if (overCap || overTotal) {
      const truncated = truncateToFit(memory, section, capLeft);
      if (truncated) {
        line = truncated.line;
        tokens = truncated.tokens;
        deltaUsed = truncated.deltaUsed;
        wasTruncated = true;
      } else {
        if (overCap) exclude(memory.id, "budget", `${section} cap ${capLeft} would be exceeded (${tokens} tok)`);
        else exclude(memory.id, "budget", `total budget ${budget} would be exceeded (${usedApprox + deltaUsed} tok)`);
        return 0;
      }
    }

    if (input.dedupeAtPack && !section.startsWith("pinned")) {
      const vector = vectorFor(memory);
      const memNums = (memory.content.match(/\d+(?:[:.,/-]\d+)*/g) ?? []).sort().join("|");
      const dup = selectedVectors.findIndex((entry) => {
        if (dot(vector, entry.vec) < PACK_DUPLICATE_THRESHOLD) return false;
        // Never collapse two near-identical memories whose numbers/dates/times differ
        // (e.g. updated "25:50" vs old "27:12", "$400,000" vs "$350,000").
        const exNums = (entry.memory.content.match(/\d+(?:[:.,/-]\d+)*/g) ?? []).sort().join("|");
        return memNums === exNums;
      });
      if (dup >= 0) {
        exclude(memory.id, "duplicate", `embedding cosine >= ${PACK_DUPLICATE_THRESHOLD} with ${selectedVectors[dup]?.memory.id}`);
        return 0;
      }
      selectedVectors.push({ memory, vec: vector });
    }
    const finalReason = wasTruncated ? reason + " (truncated to fit budget)" : reason;
    selected.push({
      memory,
      section,
      score: section.startsWith("pinned") ? 1 : scoreOf(memory.id),
      rank: rankOf(memory.id),
      tokens,
      reason: finalReason,
      line,
      protectedCoverage,
    });
    lineCount += 1;
    seen.add(memory.id);
    excluded.delete(memory.id);
    usedApprox += deltaUsed;
    sectionUsed.set(section, (sectionUsed.get(section) ?? 0) + tokens);
    if (input.dedupeAtPack && !section.startsWith("pinned")) {
      const pId = parentIdOf(memory);
      if (pId) {
        coveredParentIds.add(pId);
        dropRawParentIfCovered(pId);
      }
    }
    return tokens;
  };

  // Helper: reserve the best matching candidate for each uncovered aspect BEFORE
  // lower-priority sections (like `recent`) can consume the budget.
  const runCoveragePass = (): void => {
    if (aspects.length < 2) return;
    const relevantSection =
      sections.find((s) => s.name === "relevant") ??
      sections.find((s) => !s.filter?.pinned && s.name !== "recent") ??
      sections[0];
    const relName = relevantSection?.name ?? "relevant";
    const relCap = Math.floor(budget * (relevantSection?.share ?? 0.7));
    const perSideCap = Math.max(120, Math.floor(Math.min(relCap, budget * 0.65) / aspects.length));

    const covered = new Set<number>();
    for (const s of selected) {
      const lower = searchTextFor(s.memory);
      for (let ai = 0; ai < aspects.length; ai++) {
        if (!covered.has(ai) && isAspectCovered(lower, aspects[ai] as QueryAspect)) covered.add(ai);
      }
    }

    for (let ai = 0; ai < aspects.length; ai++) {
      if (covered.has(ai)) continue;
      const aspect = aspects[ai] as QueryAspect;
      let bestCand: PackCandidate | null = null;
      let bestMetric = -1;
      for (const c of candidatesSorted) {
        if (seen.has(c.memory.id)) continue;
        if (input.suppressContradictions && input.suppressed.has(c.memory.id)) continue;
        const lower = searchTextFor(c.memory);
        const match = aspectMatchScore(lower, aspect);
        if (match <= 0) continue;
        if (!isAspectCovered(lower, aspect) && match < 0.5) continue;
        const metric = match * 2 + combinedScoreOf(c);
        if (metric > bestMetric) {
          bestMetric = metric;
          bestCand = c;
        }
      }
      if (!bestCand) continue;
      const added = trySelect(
        bestCand.memory,
        relName,
        Math.min(perSideCap, Math.max(0, budget - usedApprox)),
        `coverage: side ${ai + 1}/${aspects.length} "${aspect.label}"`,
        true,
      );
      if (added > 0) covered.add(ai);
    }
  };

  // 1. Quota-first: pinned first, then coverage guarantee for multi-aspect queries
  //    (so `recent` never steals budget from a comparison side), then remaining sections.
  for (const section of sections) {
    if (!section.filter?.pinned) continue;
    const cap = Math.floor(budget * section.share);
    let capLeft = cap;
    for (const memory of listFor(section)) {
      if (capLeft <= 0) break;
      capLeft -= trySelect(memory, section.name, capLeft, "pinned by metadata.pin");
    }
  }

  runCoveragePass();

  const replyIndex = new Map<string, Memory>();
  for (const m of pool.values()) {
    if (!isChatTurn(m)) continue;
    const p = typeof m.metadata?.chunkParent === "string" ? (m.metadata.chunkParent as string) : null;
    const idx = typeof m.metadata?.chunkIndex === "number" ? (m.metadata.chunkIndex as number) : null;
    if (p && idx !== null) replyIndex.set(`${p}|${idx}`, m);
  }
  let inlineRepliesAdded = 0;
  let inlineReplyTokens = 0;
  const maxInlineReplyTokens = Math.floor(budget * 0.12);

  for (const section of sections) {
    if (section.filter?.pinned) continue;
    const cap = Math.floor(budget * section.share);
    let capLeft = Math.max(0, cap - (sectionUsed.get(section.name) ?? 0));
    const list = listFor(section);
    for (const memory of list) {
      if (capLeft <= 0) break;
      const reason = section.name === "recent"
        ? `recent: created ${memory.createdAt}`
        : `relevant: rank ${rankOf(memory.id)} score ${round(scoreOf(memory.id), 3)} (bm25 ${round(candidateById.get(memory.id)?.bm25 ?? 0, 2)}, vector ${round(candidateById.get(memory.id)?.vector ?? 0, 3)})`;
      const added = trySelect(memory, section.name, capLeft, reason);
      capLeft -= added;
      // Pair top-ranked chat turns or explicit question turns with their short
      // immediate reply (idx + 1) within a strict token cap so low-score tail
      // noise cannot starve Q->A answers and replies never crowd out other sessions.
      if (
        added > 0 &&
        section.name !== "recent" &&
        capLeft > 0 &&
        inlineRepliesAdded < 6 &&
        inlineReplyTokens < maxInlineReplyTokens &&
        isChatTurn(memory) &&
        (rankOf(memory.id) <= 6 || memory.content.trim().endsWith("?"))
      ) {
        const p = typeof memory.metadata?.chunkParent === "string" ? (memory.metadata.chunkParent as string) : null;
        const idx = typeof memory.metadata?.chunkIndex === "number" ? (memory.metadata.chunkIndex as number) : null;
        const reply = p && idx !== null ? replyIndex.get(`${p}|${idx + 1}`) : undefined;
        if (reply && !seen.has(reply.id) && estTokensOf(reply) <= 100) {
          const rAdded = trySelect(
            reply,
            section.name,
            Math.min(capLeft, maxInlineReplyTokens - inlineReplyTokens),
            `reply: follows ${memory.id} (chunk ${idx! + 1})`,
          );
          if (rAdded > 0) {
            capLeft -= rAdded;
            inlineReplyTokens += rAdded;
            inlineRepliesAdded += 1;
          }
        }
      }
    }
  }

  // 1b. Neighbor expansion:
  // - For split documents (no chat role), expand adjacent chunks immediately.
  // - For chat turns (metadata.role present), only expand SHORT adjacent turns
  //   (<= 120 est tokens, e.g. a quick Q/A pair like "Which city?" -> "Chicago.")
  //   so verbose 450-token filler essays never crowd out evidence from other sessions.
  const selectedSnapshot = [...selected];
  const expandNeighbors = (itemsToExpand: Selected[], shortChatOnly: boolean): void => {
    for (const s of itemsToExpand) {
      if (usedApprox >= budget) break;
      const parent = typeof s.memory.metadata?.chunkParent === "string" ? (s.memory.metadata.chunkParent as string) : null;
      const idx = typeof s.memory.metadata?.chunkIndex === "number" ? (s.memory.metadata.chunkIndex as number) : null;
      if (!parent || idx === null) continue;
      const chatParent = isChatTurn(s.memory);
      if (shortChatOnly && !chatParent) continue;
      if (!shortChatOnly && chatParent) continue;
      const neighbors = [...pool.values()]
        .filter((m) => {
          if (seen.has(m.id)) return false;
          const p = typeof m.metadata?.chunkParent === "string" ? (m.metadata.chunkParent as string) : null;
          const i = typeof m.metadata?.chunkIndex === "number" ? (m.metadata.chunkIndex as number) : null;
          if (p !== parent || i === null || Math.abs(i - idx) !== 1) return false;
          if (shortChatOnly && estTokensOf(m) > 120 && scoreOf(m.id) < 0.35) return false;
          return true;
        })
        .sort((a, b) => (scoreOf(b.id) - scoreOf(a.id)) || (Math.abs(((a.metadata?.chunkIndex as number) ?? 0) - idx) - Math.abs(((b.metadata?.chunkIndex as number) ?? 0) - idx)));
      for (const n of neighbors) {
        if (usedApprox >= budget) break;
        trySelect(n, s.section, null, `neighbor: adjacent to ${s.memory.id} (chunk ${String(n.metadata?.chunkIndex)})`);
      }
    }
  };
  expandNeighbors(selectedSnapshot, false); // split documents first
  expandNeighbors(selectedSnapshot, true);  // compact chat turn pairs next

  // 2. Leftover goes to relevance order (E5's quotaPack does the same).
  const fillStart = usedApprox;
  for (const c of candidatesSorted) {
    if (usedApprox >= budget) break;
    if (seen.has(c.memory.id)) continue;
    trySelect(c.memory, "fill", null, `fill: rank ${c.rank} score ${round(c.score, 3)}`);
  }
  const fillUsed = Math.max(0, usedApprox - fillStart);

  // 3. Low-score candidates that were never considered get a manifest entry.
  for (const c of input.candidates) {
    if (!excluded.has(c.memory.id) && !seen.has(c.memory.id) && c.score <= 0) {
      exclude(c.memory.id, "low_score", `retrieval score ${round(c.score, 3)} <= 0`);
    }
  }

  // 4. Placement, then an exact recount. BPE is order-sensitive, so a
  //    rearrangement can change the count; trim the weakest unprotected items
  //    until the emitted context fits the budget strictly.
  let arranged: Selected[];
  if (input.chronological && input.placement === "relevance") {
    // Timeline order for temporal and state-update queries:
    // 1. Pinned items first.
    // 2. Primary evidence (direct query-term hits, protected coverage sides, or
    //    top-8 hybrid candidates) sorted oldest -> newest so updates cleanly
    //    follow stale values without unrelated filler interleaved between them.
    // 3. Lower-signal supporting context (still kept for vector/synonym recall).
    const pinnedItems = selected.filter((s) => s.section === "pinned");
    const nonPinned = selected.filter((s) => s.section !== "pinned");
    const isPrimary = (s: Selected): boolean =>
      s.protectedCoverage ||
      (termBonusById.get(s.memory.id) ?? 0) > 0 ||
      s.rank <= 6;
    const chronoSort = (a: Selected, b: Selected): number => {
      const ta = sortTimestampOf(a.memory);
      const tb = sortTimestampOf(b.memory);
      if (ta !== tb) return ta - tb;
      const pa = typeof a.memory.metadata?.chunkParent === "string" ? (a.memory.metadata.chunkParent as string) : "";
      const pb = typeof b.memory.metadata?.chunkParent === "string" ? (b.memory.metadata.chunkParent as string) : "";
      if (pa && pb && pa === pb) {
        const ia = typeof a.memory.metadata?.chunkIndex === "number" ? (a.memory.metadata.chunkIndex as number) : 0;
        const ib = typeof b.memory.metadata?.chunkIndex === "number" ? (b.memory.metadata.chunkIndex as number) : 0;
        return ia - ib;
      }
      return a.rank - b.rank || a.memory.id.localeCompare(b.memory.id);
    };
    const primary = nonPinned.filter(isPrimary).sort(chronoSort);
    const supporting = nonPinned.filter((s) => !isPrimary(s)).sort(chronoSort);
    arranged = [...pinnedItems, ...primary, ...supporting];
  } else {
    arranged = arrange(selected, input.placement);
    // Keep chunk siblings adjacent in order for coherence (only when parent matches).
    if (arranged.some((s) => typeof s.memory.metadata?.chunkParent === "string")) {
      const pos = new Map(arranged.map((s, i) => [s.memory.id, i]));
      arranged = [...arranged].sort((a, b) => {
        const pa = typeof a.memory.metadata?.chunkParent === "string" ? (a.memory.metadata.chunkParent as string) : null;
        const pb = typeof b.memory.metadata?.chunkParent === "string" ? (b.memory.metadata.chunkParent as string) : null;
        if (pa && pb && pa === pb) {
          const ia = typeof a.memory.metadata?.chunkIndex === "number" ? (a.memory.metadata.chunkIndex as number) : 0;
          const ib = typeof b.memory.metadata?.chunkIndex === "number" ? (b.memory.metadata.chunkIndex as number) : 0;
          return ia - ib;
        }
        return (pos.get(a.memory.id) ?? 0) - (pos.get(b.memory.id) ?? 0);
      });
    }
  }

  const buildKeyFactsLines = (items: Selected[]): string[] => {
    if (!input.includeKeyFacts || budget < 400 || items.length < 2) return [];
    // Keep digest compact so it never crowds out raw evidence blocks inside the budget.
    const maxDigestTokens = plan.wantsCount
      ? Math.min(560, Math.max(200, Math.floor(budget * 0.16)))
      : Math.min(520, Math.max(180, Math.floor(budget * 0.16)));
    const maxLines = plan.wantsCount ? 18 : 14;
    type DigestCand = { ts: number; refIdx: number; refTag: string; memId: string; dateStr: string; sent: string; score: number; role: string; hasValue: boolean; orderInMem: number };
    const candidates: DigestCand[] = [];
    const seenSent = new Set<string>();
    const asksAssistant = /\b(?:you (?:suggest|recommend|advise|mention|say|said|tell|told|give|gave|list|listed)|recommended|suggested)\b/i.test(input.query);
    const concreteValRe = /(?:\$\s?\d[\d,.]*|\b\d{1,2}:\d{2}\b|\b\d+(?:\.\d+)?\s*(?:days?|weeks?|months?|years?|hours?|minutes?|%|km|miles?|dollars?|lbs?|kg|oz)\b|\bDr\.\s+[A-Z][a-z]+\b)/;

    items.forEach((s, i) => {
      if (s.section === "pinned") return;
      const cand = candidateById.get(s.memory.id);
      const role = typeof s.memory.metadata?.role === "string" ? s.memory.metadata.role : "";
      const isStrong =
        s.protectedCoverage ||
        (termBonusById.get(s.memory.id) ?? 0) > 0 ||
        s.rank <= 24;
      if (!isStrong) return;
      const allowSemantic =
        !asksAssistant &&
        role === "user" &&
        s.memory.content.length <= 420 &&
        (s.rank <= 14 || (cand?.vector ?? 0) >= 0.25);
      const sents = extractKeySentences(s.memory.content, plan, 2, allowSemantic);
      if (sents.length === 0) return;
      const dateStr = sessionDateOf(s.memory) ?? "undated";
      const ts = sortTimestampOf(s.memory);
      const resolved = includeResolvedDates ? resolvedNoteOf(s.memory) : "";
      const roleBonus = !asksAssistant && role === "user" ? 0.7 : 0;
      sents.forEach((sent, orderInMem) => {
        const key = sent.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (key.length < 8 || seenSent.has(key)) return;
        seenSent.add(key);
        const includeRes = resolved && /\b(?:ago|yesterday|today|tomorrow|last\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i.test(sent) ? resolved : "";
        const hasValue = concreteValRe.test(sent);
        const valueBonus = hasValue ? 0.4 : 0;
        const sentTermHits = plan.coreTerms.filter((t) => termMatchesText(sent.replace(/^[A-Z][a-zA-Z'_-]{0,20}:\s*/, "").toLowerCase(), t)).length;
        const sentRelBonus = includeRes ? 0.6 : 0;
        candidates.push({
          ts,
          refIdx: i + 1,
          refTag: `E${i + 1}`,
          memId: s.memory.id,
          dateStr,
          sent: sent + includeRes,
          score: s.score + (termBonusById.get(s.memory.id) ?? 0) + roleBonus + valueBonus + sentTermHits * 0.45 + sentRelBonus + (s.memory.metadata?.observation === true ? 0.4 : s.memory.metadata?.distilled === true ? 0.35 : 0),
          role,
          hasValue,
          orderInMem,
        });
      });
    });
    if (candidates.length < 2) return [];
    // For non-assistant queries in chat stores, prefer concise user statements
    // in the digest while keeping all assistant blocks below for full support.
    const userFacts = !asksAssistant ? candidates.filter((c) => c.role === "user") : [];
    const poolFacts = userFacts.length >= 2 ? userFacts : candidates;
    // Pick the HIGHEST-SCORING sentence per unique memory FIRST (round-robin
    // breadth across sessions/items), then allow second sentences if digest budget remains.
    poolFacts.sort((a, b) => b.score - a.score || a.orderInMem - b.orderInMem || a.ts - b.ts || a.refIdx - b.refIdx);
    const firstPass = new Set<string>();
    const prioritized: DigestCand[] = [];
    const remainder: DigestCand[] = [];
    for (const c of poolFacts) {
      if (!firstPass.has(c.memId)) {
        firstPass.add(c.memId);
        prioritized.push(c);
      } else {
        remainder.push(c);
      }
    }
    // Breadth is guaranteed structurally above: every memory's best sentence
    // enters `prioritized` before any second sentence enters `remainder`.
    // Within the first pass, score order matters — chronological emission was
    // measured to truncate newest knowledge-update facts (haystack inDigest
    // 16/24 -> 9/24), so keep highest-scoring first.
    prioritized.sort((a, b) => b.score - a.score || a.ts - b.ts || a.refIdx - b.refIdx);
    remainder.sort((a, b) => b.score - a.score || a.ts - b.ts || a.refIdx - b.refIdx);
    const orderedCandidates = [...prioritized, ...remainder];

    const chosen: DigestCand[] = [];
    let digestTok = 16;
    for (const c of orderedCandidates) {
      if (chosen.length >= maxLines) break;
      const line = `- [${c.dateStr} | ${c.refTag}] ${c.sent}`;
      const t = tokenizer.count(line) + 1;
      if (digestTok + t > maxDigestTokens && chosen.length >= 2) continue;
      if (digestTok + t > maxDigestTokens) break;
      chosen.push(c);
      digestTok += t;
    }
    if (chosen.length < 2) return [];
    chosen.sort((a, b) => a.ts - b.ts || a.refIdx - b.refIdx);
    const out: string[] = [
      "## Key Facts (chronological, oldest to newest — later dates supersede earlier ones)",
      ...chosen.map((c) => `- [${c.dateStr} | ${c.refTag}] ${c.sent}`),
    ];
    // Append deterministic computed candidates (currency/duration sums, date diffs)
    // citing exact `[E#]` blocks so downstream LLMs avoid arithmetic slips.
    const compBlocks: ComposableBlock[] = items.map((s, idx) => ({
      refTag: `E${idx + 1}`,
      text: s.memory.content,
      date: sessionDateOf(s.memory),
      role: typeof s.memory.metadata?.role === "string" ? s.memory.metadata.role : null,
      resolvedDates: (s.memory.metadata as { signals?: { resolvedRefs?: ResolvedDateRef[] } } | undefined)?.signals?.resolvedRefs,
    }));
    const comp = composeEvidence(input.query, compBlocks);
    // Confidence guard: only emit Computed Signals when confidence is high;
    // otherwise fall back cleanly to raw evidence + LLM.
    if (comp.confidence === "high" && comp.summaryLines.length > 0) {
      out.push("", "## Computed Signals (verify against [E#] blocks below)", ...comp.summaryLines);
    }
    out.push("");
    return out;
  };

  const render = (items: Selected[]): string => {
    const useChronoHeader = Boolean(input.chronological && input.placement === "relevance");
    const isPrimaryItem = (s: Selected): boolean =>
      s.protectedCoverage || (termBonusById.get(s.memory.id) ?? 0) > 0 || s.rank <= 6;
    const keyFactsLines = buildKeyFactsLines(items);
    const linesOut: string[] = [...keyFactsLines];
    let primaryHeaderAdded = false;
    let supportHeaderAdded = false;
    items.forEach((s, i) => {
      if (useChronoHeader && s.section !== "pinned") {
        const primary = isPrimaryItem(s);
        if (primary && !primaryHeaderAdded) {
          linesOut.push("## Primary Evidence (chronological, oldest to newest)");
          primaryHeaderAdded = true;
        } else if (!primary && !supportHeaderAdded) {
          linesOut.push("## Additional Context");
          supportHeaderAdded = true;
        }
      }
      const line = s.line.startsWith("[")
        ? s.line.replace(/^\[([^\]]+)\]/, `[E${i + 1}|$1]`)
        : `[E${i + 1}] ${s.line}`;
      linesOut.push(line);
    });
    return linesOut.join("\n");
  };

  let context = render(arranged);
  let tokens = tokenizer.count(context);
  while (tokens > budget && arranged.length > 0) {
    let worst = -1;
    let worstVal = Infinity;
    // Keep `user` turns from being starved during exact-budget trim on first-person queries.
    for (let i = 0; i < arranged.length; i++) {
      const a = arranged[i] as Selected;
      const protBonus = a.protectedCoverage ? 10 : a.section === "pinned" ? 5 : 0;
      const evidenceBonus = plan.wantsTime && DURATION_RE.test(a.memory.content) ? 0.1 : 0;
      const trimRoleBonus = isFirstPersonQuery && a.memory.metadata?.role === "user" ? 0.25 : 0;
      const av = a.score + (termBonusById.get(a.memory.id) ?? 0) + evidenceBonus + trimRoleBonus + protBonus;
      if (av < worstVal || (av === worstVal && a.rank > (arranged[worst]?.rank ?? -1))) {
        worstVal = av;
        worst = i;
      }
    }
    if (worst < 0) break;
    const [dropped] = arranged.splice(worst, 1);
    if (dropped) {
      exclude(dropped.memory.id, "budget", `dropped after placement to keep the exact budget (${tokens} > ${budget} tok)`);
    }
    context = render(arranged);
    tokens = tokenizer.count(context);
  }

  const prefixTokens = arranged
    .filter((s) => s.section === "pinned")
    .reduce((sum, s) => sum + s.tokens, 0);
  const { cache, cost } = computeCost(tokens, prefixTokens, input.costModel, input.outputTokens);

  const items: PackedItem[] = arranged.map((s, i) => ({
    memoryId: s.memory.id,
    section: s.section,
    rank: s.rank,
    score: round(s.score, 4),
    tokens: s.tokens,
    position: i + 1,
    reason: s.reason,
    preview: preview(s.memory.content),
  }));

  const manifestSections = sections.map((s) => ({
    name: s.name,
    budget: Math.floor(budget * s.share),
    used: sectionUsed.get(s.name) ?? 0,
  }));
  if (fillUsed > 0) manifestSections.push({ name: "fill", budget: Math.max(0, budget - fillStart), used: fillUsed });

  const finalBlocks: ComposableBlock[] = arranged.map((s, idx) => ({
    refTag: `E${idx + 1}`,
    text: s.memory.content,
    date: sessionDateOf(s.memory),
    role: typeof s.memory.metadata?.role === "string" ? s.memory.metadata.role : null,
    resolvedDates: (s.memory.metadata as { signals?: { resolvedRefs?: ResolvedDateRef[] } } | undefined)?.signals?.resolvedRefs,
  }));
  const finalComposed: ComposedEvidence = input.includeKeyFacts
    ? composeEvidence(input.query, finalBlocks)
    : { kind: "none", confidence: "low", summaryLines: [], sources: [] };
  const resolvedStyle = resolveAnswerStyle(input.query, input.answerStyle);

  const distilledIncluded = arranged.filter((s) => s.memory.metadata?.distilled === true).length;
  const manifest: Manifest = {
    manifestVersion: 1,
    requestId: input.requestId,
    query: input.query,
    budget,
    used: tokens,
    tokenizer: { id: tokenizer.id, exact: tokenizer.exact },
    embedding: input.embedding ?? { modelId: HASH_EMBEDDING_MODEL_ID, dimensions: HASH_EMBEDDING_DIMS, provider: "hash", fallback: true },
    sections: manifestSections,
    retrieval: distilledIncluded > 0 ? { ...input.retrieval, distilledIncluded } : input.retrieval,
    items,
    excluded: [...excluded.values()],
    cache,
    cost,
    adapter: input.adapter,
    answerStyle: resolvedStyle,
    answerStylePrompt: answerStyleSystemPrompt(resolvedStyle),
    ...(finalComposed.kind !== "none" ? { composed: finalComposed } : {}),
  };

  return { context, tokens, costUsd: cost.totalUsd, items, manifest };
}

// Placement: where the highest-priority items land.
// - relevance: section order (pinned, relevant, recent, fill) then rank
// - start: priority descending
// - end: priority ascending (best last)
// - sandwich: best at both ends, alternating inward (the E5-informed default)
export function arrange(items: Selected[], placement: Placement): Selected[] {
  if (placement === "relevance") {
    const sectionOrder = new Map<string, number>();
    const order = ["pinned", "relevant", "recent", "fill"];
    order.forEach((name, i) => sectionOrder.set(name, i));
    return [...items].sort(
      (a, b) =>
        (sectionOrder.get(a.section) ?? 99) - (sectionOrder.get(b.section) ?? 99) ||
        a.rank - b.rank ||
        a.memory.id.localeCompare(b.memory.id),
    );
  }
  const byPriority = [...items].sort((a, b) => b.score - a.score || a.rank - b.rank || a.memory.id.localeCompare(b.memory.id));
  if (placement === "start") return byPriority;
  if (placement === "end") return byPriority.reverse();
  // sandwich: best at the front, second best at the back, then alternate inward.
  const out: Selected[] = new Array(byPriority.length);
  let left = 0;
  let right = byPriority.length - 1;
  byPriority.forEach((item, i) => {
    if (i % 2 === 0) out[left++] = item;
    else out[right--] = item;
  });
  return out;
}
