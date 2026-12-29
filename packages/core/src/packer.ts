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
  return `[${section}] ${memory.content}`;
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
  const candidatesSorted = [...input.candidates].sort((a, b) => a.rank - b.rank);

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
    const line = lineOf(memory, section);
    const tokens = tokenizer.count(line);
    if (capLeft !== null && tokens > capLeft) {
      exclude(memory.id, "budget", `${section} cap ${capLeft} would be exceeded (${tokens} tok)`);
      return 0;
    }
    // Exact check: tokenize the context as it would be emitted.
    const nextUsed = tokenizer.count([...lines, line].join("\n"));
    if (nextUsed > budget) {
      exclude(memory.id, "budget", `total budget ${budget} would be exceeded (${nextUsed} tok)`);
      return 0;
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
    selected.push({ memory, section, score: section.startsWith("pinned") ? 1 : scoreOf(memory.id), rank: rankOf(memory.id), tokens, reason });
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
  const render = (items: Selected[]): string => items.map((s) => lineOf(s.memory, s.section)).join("\n");
  let context = render(arranged);
  let tokens = tokenizer.count(context);
  while (tokens > budget && arranged.length > 0) {
    let worst = 0;
    for (let i = 1; i < arranged.length; i++) {
      const a = arranged[i] as Selected;
      const b = arranged[worst] as Selected;
      if (a.score < b.score || (a.score === b.score && a.rank > b.rank)) worst = i;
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
