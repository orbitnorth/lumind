// Quota-first, placement-aware context packer.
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
// Token accounting uses the injected tokenizer (real BPE by default). The
// budget is enforced on the exact count of the compiled context: a tentative
// item is only accepted when the whole context, tokenized as it will be
// emitted, still fits. After placement the context is recounted and trimmed if
// reordering changed the count.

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
};

type Selected = {
  memory: Memory;
  section: string;
  score: number;
  rank: number;
  tokens: number;
  reason: string;
  line: string;
};

const PACK_DUPLICATE_THRESHOLD = 0.98;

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

function lineOf(memory: Memory, section: string): string {
  const meta = (memory.metadata ?? {}) as Record<string, unknown>;
  const tags: string[] = [];
  if (typeof meta.passage === "number" || typeof meta.passage === "string") tags.push(`p${String(meta.passage)}`);
  if (typeof meta.chunkIndex === "number") {
    const total = typeof meta.totalChunks === "number" ? `/${meta.totalChunks}` : "";
    tags.push(`c${meta.chunkIndex + 1}${total}`);
  }
  const tag = tags.length > 0 ? ` (${tags.join(" ")})` : "";
  return `[${section}]${tag} ${memory.content}`;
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

export function packContext(input: PackInput): PackedContext {
  const budget = Math.max(1, Math.floor(input.budgetTokens));
  const tokenizer = input.tokenizer ?? defaultTokenizer();
  const sections = normalizeSections(input.sections);
  const excluded = new Map<string, ExcludedItem>();
  const seen = new Set<string>();
  const selected: Selected[] = [];
  const selectedVectors: Float64Array[] = [];
  const lines: string[] = []; // selection order, exactly what the budget is checked against
  let used = 0;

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
  const q = (input.query || "").toLowerCase();
  const qTokens = Array.from(new Set(q.split(/[^a-z0-9]+/).filter(w => w.length > 2)));
  const qNumbers = ((input.query || "").match(/\d+/g) || []);
  const wantsTime = /\b(when|what time|how long|how many days|how many months|how many hours|before|after|first|last|ago|date)\b/.test(q);
  const wantsCount = /\b(how many|how much|total|number of|count)\b/.test(q);
  const wantsComparison = /\b(which .* first|which .* last|before|after|compared to|or|vs|versus)\b/.test(q);
  const lexical = (text: string, memory?: Memory) => {
    const metaSignals = (memory?.metadata as any)?.signals;
    const signalText = metaSignals ? ` ${[...(metaSignals.entities ?? []), ...(metaSignals.dates ?? []), ...(metaSignals.numbers ?? []), ...(metaSignals.timePhrases ?? []), ...(metaSignals.durations ?? []), ...(metaSignals.normalizedDates ?? [])].join(" ")}` : "";
    const lower = (text + signalText).toLowerCase();
    let s = 0;
    for (const tok of qTokens) if (lower.includes(tok)) s += /\d/.test(tok) ? 2 : (tok.length > 5 ? 1.5 : 1);
    for (const n of qNumbers) if (lower.includes(n)) s += 3;
    if (wantsTime) {
      const timeHits = (lower.match(/\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm)|\d{1,2}\/\d{1,2}|\d{4}|ago|days?|weeks?|months?|years?|hours?|minutes?)\b/g) || []).length;
      s += Math.min(8, timeHits * 0.9);
      const durationHits = (lower.match(/\b\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes)\b/g) || []).length;
      s += Math.min(6, durationHits * 2);
    }
    if (wantsCount) {
      const countHits = (lower.match(/\b\d+\b/g) || []).length;
      s += Math.min(5, countHits * 0.6);
      const durationHits = (lower.match(/\b\d+\s+(?:day|days|week|weeks|month|months|year|years|time|times|people|items|events)\b/g) || []).length;
      s += Math.min(4, durationHits * 1.5);
    }
    if (wantsComparison) {
      const actionHits = (lower.match(/\b(bought|purchased|got|ordered|started|set up|installed|attended|went|signed up|booked|received|finished|completed|cleaned)\b/g) || []).length;
      s += Math.min(4, actionHits * 0.8);
    }
    return s;
  };
  const lexicalById = new Map(input.candidates.map((c) => [c.memory.id, lexical(c.memory.content, c.memory)]));
  const maxLex = Math.max(1, ...lexicalById.values());
  const baseCombined = (c: PackCandidate) => c.score + 0.45 * ((lexicalById.get(c.memory.id) ?? 0) / maxLex);

  // Extract query aspects for coverage (comparison questions need evidence for each side).
  const aspectTerms = (): string[][] => {
    const q = (input.query || "").trim();
    const aspects: string[][] = [];
    const stop = new Set(["which","what","when","where","who","whom","how","have","had","has","been","many","much","long","before","after","first","last","happened","event","events","purchase","purchased","device","item","items","started","start","attend","attended","did","does","the","with","that","from","were","was","took","take","care","than","more","most","less","least","between","about","into","over","under","during","month","year","week","day","days","months","years","time","ago","total","number","count"]);
    const norm = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2 && !stop.has(w));

    // quoted phrases
    for (const m of q.matchAll(/"([^"]+)"|'([^']+)'/g)) {
      const p = norm(m[1] || m[2] || "");
      if (p.length) aspects.push(p.slice(0, 5));
    }
    // Capitalized multi-word names / products (>=2 tokens, avoid sentence-start-only singletons)
    for (const m of q.matchAll(/\b([A-Z][a-zA-Z0-9]+(?:\s+[A-Z0-9][a-zA-Z0-9.]+){1,4})/g)) {
      const p = norm(m[1]);
      if (p.length >= 2) aspects.push(p.slice(0, 5));
    }
    // comparison split (only when explicit comparison cue exists)
    if (/\b(or|vs\.?|versus|before|after|first|last|compared to|between)\b/i.test(q)) {
      const parts = q.split(/\b(?:or|vs\.?|versus|and|before|after|compared to|between)\b/i).map(s => s.trim()).filter(s => s.length > 3);
      if (parts.length >= 2) {
        for (const part of parts) {
          const p = norm(part);
          if (p.length >= 2) aspects.push(p.slice(0, 4));
        }
      }
    }
    // dedupe aspects
    const seenA = new Set<string>();
    return aspects.filter(a => { const k=a.join(" "); if(seenA.has(k) || a.length===0) return false; seenA.add(k); return true; }).slice(0, 4);
  };
  const aspects = aspectTerms();
  const aspectCovered = (text: string, aspect: string[]) => {
    const lower = text.toLowerCase();
    let hits = 0;
    for (const t of aspect) if (lower.includes(t)) hits++;
    return hits >= Math.min(2, aspect.length) || (aspect.length === 1 && hits === 1);
  };

  // Greedy MMR+coverage ordering.
  const remaining = [...input.candidates];
  const ordered: PackCandidate[] = [];
  const coveredAspects = new Set<number>();
  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      const rel = baseCombined(c);
      // redundancy penalty vs already ordered
      let maxSim = 0;
      const cv = vectorFor(c.memory);
      for (let j = Math.max(0, ordered.length - 12); j < ordered.length; j++) {
        const ov = vectorFor(ordered[j].memory);
        const sim = dot(cv, ov);
        if (sim > maxSim) maxSim = sim;
      }
      // coverage bonus for uncovered aspects
      let covBonus = 0;
      for (let ai = 0; ai < aspects.length; ai++) {
        if (coveredAspects.has(ai)) continue;
        if (aspectCovered(c.memory.content, aspects[ai])) covBonus += 0.12;
      }
      const val = rel - 0.25 * maxSim + covBonus;
      if (val > bestVal) { bestVal = val; bestIdx = i; }
    }
    const [picked] = remaining.splice(bestIdx, 1);
    ordered.push(picked);
    for (let ai = 0; ai < aspects.length; ai++) {
      if (!coveredAspects.has(ai) && aspectCovered(picked.memory.content, aspects[ai])) coveredAspects.add(ai);
    }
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

  const truncateToFit = (memory: Memory, section: string, capLeft: number | null): { line: string; tokens: number; nextUsed: number } | null => {
    // Leave room for the section prefix and a truncation marker.
    const base = lineOf(memory, section);
    const prefix = base.endsWith(memory.content) ? base.slice(0, base.length - memory.content.length) : `[${section}] `;
    const marker = " ...[truncated]";
    const overhead = tokenizer.count(prefix + marker);
    const room = Math.max(0, Math.min(capLeft ?? budget, budget - (used + overhead + (lines.length > 0 ? 1 : 0))));
    if (room <= 20) return null;

    // Pick a window that best matches the query (so we don't keep only the head).
    const content = memory.content;
    const q = (input.query || "").toLowerCase();
    const qWords = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const wantsTime = /\b(when|what time|how long|how many days|how many months|how many hours|before|after|first|last|ago|date)\b/.test(q);
    const wantsCount = /\b(how many|how much|total|number of|count)\b/.test(q);
    let start = 0;
    if (qWords.length > 0 && content.length > 400) {
      const lower = content.toLowerCase();
      const weight = (w: string) => (/\d/.test(w) ? 5 : w.length > 5 ? 2 : 1);
      const scoreWindow = (window: string) => {
        let score = 0;
        for (const w of qWords) if (window.includes(w)) score += weight(w);
        if (wantsTime || wantsCount) {
          const dur = (window.match(/\b\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes)\b/g) || []).length;
          score += Math.min(8, dur * 4);
          const dates = (window.match(/\b(?:january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?)\b/g) || []).length;
          score += Math.min(4, dates * 1.5);
        }
        return score;
      };
      let bestPos = 0;
      let bestScore = -1;
      // sample candidate positions
      const step = Math.max(80, Math.floor(content.length / 40));
      for (let pos = 0; pos < content.length; pos += step) {
        const score = scoreWindow(lower.slice(pos, pos + 1200));
        if (score > bestScore) { bestScore = score; bestPos = pos; }
      }
      // also check exact positions of specific query words
      for (const w of qWords) {
        const bonus = weight(w);
        if (bonus < 2) continue;
        let from = 0;
        while (true) {
          const idx = lower.indexOf(w, from);
          if (idx < 0) break;
          const pos = Math.max(0, idx - 200);
          const score = scoreWindow(lower.slice(pos, pos + 1200));
          if (score > bestScore) { bestScore = score; bestPos = pos; }
          from = idx + w.length;
        }
      }
      start = bestPos;
    }

    // Binary search on character length (end) from chosen start.
    let lo = 0;
    let hi = content.length - start;
    let best: { line: string; tokens: number; nextUsed: number } | null = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const slice = (start > 0 ? "…" : "") + content.slice(start, start + mid).trimEnd() + marker;
      const candidate = prefix + slice;
      const tokens = tokenizer.count(candidate);
      const nextUsed = tokenizer.count([...lines, candidate].join("\n"));
      const capOk = capLeft === null || tokens <= capLeft;
      if (capOk && nextUsed <= budget) {
        best = { line: candidate, tokens, nextUsed };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // fallback: try from start if windowed attempt failed
    if (!best && start > 0) {
      let lo2 = 0, hi2 = content.length;
      while (lo2 <= hi2) {
        const mid = Math.floor((lo2 + hi2) / 2);
        const candidate = prefix + content.slice(0, mid).trimEnd() + marker;
        const tokens = tokenizer.count(candidate);
        const nextUsed = tokenizer.count([...lines, candidate].join("\n"));
        const capOk = capLeft === null || tokens <= capLeft;
        if (capOk && nextUsed <= budget) { best = { line: candidate, tokens, nextUsed }; lo2 = mid + 1; }
        else hi2 = mid - 1;
      }
    }
    return best;
  };

  // Returns the tokens added, or 0 when the item was not selected.
  const trySelect = (memory: Memory, section: string, capLeft: number | null, reason: string): number => {
    if (seen.has(memory.id)) return 0;
    if (!section.startsWith("pinned") && input.suppressContradictions) {
      const sup = input.suppressed.get(memory.id);
      if (sup) {
        exclude(memory.id, "contradiction", `suppressed by newer ${sup.byId}: ${sup.reason}`);
        return 0;
      }
    }
    let line = lineOf(memory, section);
    let tokens = tokenizer.count(line);
    let nextUsed = tokenizer.count([...lines, line].join("\n"));
    let wasTruncated = false;

    const overCap = capLeft !== null && tokens > capLeft;
    const overTotal = nextUsed > budget;
    if (overCap || overTotal) {
      // If the full memory doesn't fit, try a truncated version so relevant evidence is not dropped entirely.
      const truncated = truncateToFit(memory, section, capLeft);
      if (truncated) {
        line = truncated.line;
        tokens = truncated.tokens;
        nextUsed = truncated.nextUsed;
        wasTruncated = true;
      } else {
        if (overCap) exclude(memory.id, "budget", `${section} cap ${capLeft} would be exceeded (${tokens} tok)`);
        else exclude(memory.id, "budget", `total budget ${budget} would be exceeded (${nextUsed} tok)`);
        return 0;
      }
    }

    if (input.dedupeAtPack && !section.startsWith("pinned")) {
      const vector = vectorFor(memory);
      const dup = selectedVectors.findIndex((s) => dot(vector, s) >= PACK_DUPLICATE_THRESHOLD);
      if (dup >= 0) {
        exclude(memory.id, "duplicate", `embedding cosine >= ${PACK_DUPLICATE_THRESHOLD} with ${selected[dup]?.memory.id}`);
        return 0;
      }
      selectedVectors.push(vector);
    }
    const finalReason = wasTruncated ? reason + " (truncated to fit budget)" : reason;
    selected.push({ memory, section, score: section.startsWith("pinned") ? 1 : scoreOf(memory.id), rank: rankOf(memory.id), tokens, reason: finalReason, line });
    lines.push(line);
    seen.add(memory.id);
    excluded.delete(memory.id);
    used = nextUsed;
    sectionUsed.set(section, (sectionUsed.get(section) ?? 0) + tokens);
    return tokens;
  };

  // 1. Quota-first: each section gets its share before anything is filled.
  for (const section of sections) {
    const cap = Math.floor(budget * section.share);
    let capLeft = cap;
    const list = listFor(section);
    for (const memory of list) {
      if (capLeft <= 0) break;
      const reason = section.filter?.pinned
        ? "pinned by metadata.pin"
        : section.name === "recent"
          ? `recent: created ${memory.createdAt}`
          : `relevant: rank ${rankOf(memory.id)} score ${round(scoreOf(memory.id), 3)} (bm25 ${round(candidateById.get(memory.id)?.bm25 ?? 0, 2)}, vector ${round(candidateById.get(memory.id)?.vector ?? 0, 3)})`;
      capLeft -= trySelect(memory, section.name, capLeft, reason);
    }
  }

  // 1b. Coverage pass: ensure multi-aspect queries include evidence for each aspect.
  if (aspects.length > 1) {
    const covered = new Set<number>();
    for (const s of selected) {
      for (let ai = 0; ai < aspects.length; ai++) {
        if (!covered.has(ai) && aspectCovered(s.memory.content, aspects[ai])) covered.add(ai);
      }
    }
    const relevantSection = sections.find((s) => s.name === "relevant") ?? sections.find((s) => !s.filter?.pinned) ?? sections[0];
    const relName = relevantSection?.name ?? "relevant";
    const relCap = Math.floor(budget * (relevantSection?.share ?? 0.7));
    let relUsed = sectionUsed.get(relName) ?? 0;
    for (let ai = 0; ai < aspects.length; ai++) {
      if (covered.has(ai)) continue;
      const pick = candidatesSorted.find((c) => !seen.has(c.memory.id) && aspectCovered(c.memory.content, aspects[ai]));
      if (!pick) continue;
      const capLeft = Math.max(0, relCap - relUsed);
      // allow borrowing from total budget even if section cap is tight
      const added = trySelect(pick.memory, relName, capLeft > 0 ? capLeft : null, `coverage: aspect ${ai + 1}/${aspects.length} "${aspects[ai].slice(0, 3).join(" ")}"`);
      if (added > 0) { relUsed += added; covered.add(ai); }
    }
  }

  // 1c. Temporal/count evidence pass: include chunks with explicit duration/count patterns.
  if (/\b(how long|how many|how much time)\b/i.test(input.query || "")) {
    const relName2 = (sections.find((s) => s.name === "relevant") ?? sections[0])?.name ?? "relevant";
    const relCap2 = Math.floor(budget * ((sections.find((s) => s.name === relName2)?.share ?? 0.7)));
    let relUsed2 = sectionUsed.get(relName2) ?? 0;
    const durRe = /\b\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes)\b/i;
    for (const c of candidatesSorted) {
      if (seen.has(c.memory.id)) continue;
      if (!durRe.test(c.memory.content)) continue;
      const lower = c.memory.content.toLowerCase();
      const qTerms = (input.query || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3);
      const shared = qTerms.filter(w => lower.includes(w)).length;
      if (shared < 2 && qTerms.length > 1) continue;
      const capLeft = Math.max(0, relCap2 - relUsed2);
      const added = trySelect(c.memory, relName2, capLeft > 0 ? capLeft : null, "evidence: duration/count pattern match");
      if (added > 0) { relUsed2 += added; if (relUsed2 >= relCap2) break; }
    }
  }

  // 1c. Neighbor expansion: when a selected chunk has chunk metadata, pull adjacent chunks.
  const selectedSnapshot = [...selected];
  for (const s of selectedSnapshot) {
    if (used >= budget) break;
    const parent = typeof s.memory.metadata?.chunkParent === "string" ? (s.memory.metadata.chunkParent as string) : null;
    const idx = typeof s.memory.metadata?.chunkIndex === "number" ? (s.memory.metadata.chunkIndex as number) : null;
    if (!parent || idx === null) continue;
    const neighbors = [...pool.values()].filter((m) => {
      if (seen.has(m.id)) return false;
      const p = typeof m.metadata?.chunkParent === "string" ? (m.metadata.chunkParent as string) : null;
      const i = typeof m.metadata?.chunkIndex === "number" ? (m.metadata.chunkIndex as number) : null;
      return p === parent && i !== null && Math.abs(i - idx) === 1;
    }).sort((a,b)=> (Math.abs(((a.metadata?.chunkIndex as number)??0)-idx) - Math.abs(((b.metadata?.chunkIndex as number)??0)-idx)));
    for (const n of neighbors) {
      if (used >= budget) break;
      trySelect(n, s.section, null, `neighbor: adjacent to ${s.memory.id} (chunk ${String(n.metadata?.chunkIndex)})`);
    }
  }

  // 2. Leftover goes to relevance order (E5's quotaPack does the same).
  const fillStart = used;
  for (const c of candidatesSorted) {
    if (used >= budget) break;
    if (seen.has(c.memory.id)) continue;
    trySelect(c.memory, "fill", null, `fill: rank ${c.rank} score ${round(c.score, 3)}`);
  }
  const fillUsed = used - fillStart;

  // 3. Low-score candidates that were never considered get a manifest entry.
  for (const c of input.candidates) {
    if (!excluded.has(c.memory.id) && !seen.has(c.memory.id) && c.score <= 0) {
      exclude(c.memory.id, "low_score", `retrieval score ${round(c.score, 3)} <= 0`);
    }
  }

  // 4. Placement, then an exact recount. BPE is order-sensitive, so a
  //    rearrangement can change the count; trim the weakest items until the
  //    emitted context fits the budget.
  let arranged = arrange(selected, input.placement);
  // Keep chunk siblings in order for coherence.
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
  const render = (items: Selected[]): string => items.map((s, i) => {
    const line = s.line.startsWith("[") ? s.line.replace(/^\[([^\]]+)\]/, `[E${i + 1}|$1]`) : `[E${i + 1}] ${s.line}`;
    return line;
  }).join("\n");
  let context = render(arranged);
  let tokens = tokenizer.count(context);
  while (tokens > budget && arranged.length > 0) {
    let worst = 0;
    const ql = (input.query || "").toLowerCase();
    const wantsTC = /\b(how long|how many|when|before|after|first|last|days|months|years|hours|date)\b/.test(ql);
    const evidenceWeight = (s: Selected) => {
      if (!wantsTC) return 0;
      const lower = s.memory.content.toLowerCase();
      const dur = (lower.match(/\b\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes)\b/g) || []).length;
      const date = (lower.match(/\b(?:january|february|march|april|may|june|july|august|september|october|november|december|\d{1,2}[\/\-]\d{1,2})\b/g) || []).length;
      return Math.min(0.25, dur * 0.08 + date * 0.03);
    };
    for (let i = 1; i < arranged.length; i++) {
      const a = arranged[i] as Selected;
      const b = arranged[worst] as Selected;
      const av = a.score + evidenceWeight(a);
      const bv = b.score + evidenceWeight(b);
      if (av < bv || (av === bv && a.rank > b.rank)) worst = i;
    }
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
  if (fillUsed > 0) manifestSections.push({ name: "fill", budget: budget - fillStart, used: fillUsed });

  const manifest: Manifest = {
    manifestVersion: 1,
    requestId: input.requestId,
    query: input.query,
    budget,
    used: tokens,
    tokenizer: { id: tokenizer.id, exact: tokenizer.exact },
    embedding: input.embedding ?? { modelId: HASH_EMBEDDING_MODEL_ID, dimensions: HASH_EMBEDDING_DIMS, provider: "hash", fallback: true },
    sections: manifestSections,
    retrieval: input.retrieval,
    items,
    excluded: [...excluded.values()],
    cache,
    cost,
    adapter: input.adapter,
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
