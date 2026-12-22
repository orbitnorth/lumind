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
import { cosine, embed, round, tokenEstimate } from "./text.ts";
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

function itemTokens(memory: Memory, section: string): number {
  return tokenEstimate(`[${section}] ${memory.content}`);
}

function preview(text: string, n = 72): string {
  return text.length <= n ? text : `${text.slice(0, n - 1)}…`;
}

export function packContext(input: PackInput): PackedContext {
  const budget = Math.max(1, Math.floor(input.budgetTokens));
  const sections = normalizeSections(input.sections);
  const excluded = new Map<string, ExcludedItem>();
  const seen = new Set<string>();
  const selected: Selected[] = [];
  const selectedVectors: Float64Array[] = [];
  let used = 0;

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

  const trySelect = (memory: Memory, section: string, capLeft: number | null, reason: string): boolean => {
    if (seen.has(memory.id)) return false;
    if (!section.startsWith("pinned") && input.suppressContradictions) {
      const sup = input.suppressed.get(memory.id);
      if (sup) {
        exclude(memory.id, "contradiction", `suppressed by newer ${sup.byId}: ${sup.reason}`);
        return false;
      }
    }
    if (input.dedupeAtPack && !section.startsWith("pinned")) {
      const v = embed(memory.content);
      const dup = selectedVectors.findIndex((s) => cosine(v, s) >= PACK_DUPLICATE_THRESHOLD);
      if (dup >= 0) {
        exclude(memory.id, "duplicate", `hash-embedding cosine >= ${PACK_DUPLICATE_THRESHOLD} with ${selected[dup]?.memory.id}`);
        return false;
      }
      const tokens = itemTokens(memory, section);
      if ((capLeft !== null && tokens > capLeft) || used + tokens > budget) {
        exclude(memory.id, "budget", `${section} cap ${capLeft ?? budget} or total budget ${budget} would be exceeded (${tokens} tok)`);
        return false;
      }
      selected.push({ memory, section, score: scoreOf(memory.id), rank: rankOf(memory.id), tokens, reason });
      selectedVectors.push(v);
      seen.add(memory.id);
      excluded.delete(memory.id);
      used += tokens;
      sectionUsed.set(section, (sectionUsed.get(section) ?? 0) + tokens);
      return true;
    }

    const tokens = itemTokens(memory, section);
    if ((capLeft !== null && tokens > capLeft) || used + tokens > budget) {
      exclude(memory.id, "budget", `${section} cap ${capLeft ?? budget} or total budget ${budget} would be exceeded (${tokens} tok)`);
      return false;
    }
    selected.push({ memory, section, score: section.startsWith("pinned") ? 1 : scoreOf(memory.id), rank: rankOf(memory.id), tokens, reason });
    seen.add(memory.id);
    excluded.delete(memory.id);
    used += tokens;
    sectionUsed.set(section, (sectionUsed.get(section) ?? 0) + tokens);
    return true;
  };

  // 1. Quota-first: each section gets its share before anything is filled.
  for (const section of sections) {
    const cap = Math.floor(budget * section.share);
    let capLeft = cap;
    const list = listFor(section);
    for (const memory of list) {
      if (capLeft <= 0) break;
      const before = seen.has(memory.id) ? 0 : itemTokens(memory, section.name);
      const reason = section.filter?.pinned
        ? "pinned by metadata.pin"
        : section.name === "recent"
          ? `recent: created ${memory.createdAt}`
          : `relevant: rank ${rankOf(memory.id)} score ${round(scoreOf(memory.id), 3)} (bm25 ${round(candidateById.get(memory.id)?.bm25 ?? 0, 2)}, vector ${round(candidateById.get(memory.id)?.vector ?? 0, 3)})`;
      if (trySelect(memory, section.name, capLeft, reason)) capLeft -= before;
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

  // 4. Placement.
  const arranged = arrange(selected, input.placement);
  const context = arranged.map((s) => `[${s.section}] ${s.memory.content}`).join("\n");
  const tokens = tokenEstimate(context);

  const prefixTokens = selected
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
