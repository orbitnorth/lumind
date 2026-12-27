// Manifest helpers: token/cost accounting with prompt-cache awareness.
//
// Prices are explicit model inputs, not measured vendor bills. FINDINGS.md E6:
// prompt caching changes break-even so much that memory can be the expensive
// option for short histories - so the manifest always shows the prices and the
// cache hit assumption it used.

import type { CostModel, Manifest, PackedItem, ExcludedItem } from "./types.ts";

export const DEFAULT_COST_MODEL: CostModel = {
  inputPerMTok: 3,
  cachedInputPerMTok: 0.3,
  outputPerMTok: 15,
  cacheHitRate: 0.9,
};

export const COST_NOTE =
  "Prompt-cache aware estimate with disclosed prices. Caching can invert memory-vs-full-context economics (FINDINGS E6); measure per configuration.";

export function resolveCostModel(partial?: Partial<CostModel>): CostModel {
  return { ...DEFAULT_COST_MODEL, ...(partial ?? {}) };
}

export function computeCost(
  usedTokens: number,
  prefixTokens: number,
  model: CostModel,
  outputTokens: number,
): { cache: Manifest["cache"]; cost: Manifest["cost"] } {
  const prefixHitTokens = Math.round(Math.max(0, prefixTokens) * model.cacheHitRate);
  const uncached = Math.max(0, usedTokens - prefixHitTokens);
  const inputUsd = (uncached / 1_000_000) * model.inputPerMTok;
  const cachedInputUsd = (prefixHitTokens / 1_000_000) * model.cachedInputPerMTok;
  const outputUsd = (Math.max(0, outputTokens) / 1_000_000) * model.outputPerMTok;
  return {
    cache: {
      prefixHitTokens,
      cacheHitRate: model.cacheHitRate,
      estimatedSavingsUsd:
        (prefixHitTokens / 1_000_000) * (model.inputPerMTok - model.cachedInputPerMTok),
    },
    cost: {
      inputUsd,
      cachedInputUsd,
      outputUsd,
      totalUsd: inputUsd + cachedInputUsd + outputUsd,
      prices: {
        inputPerMTok: model.inputPerMTok,
        cachedInputPerMTok: model.cachedInputPerMTok,
        outputPerMTok: model.outputPerMTok,
      },
      note: COST_NOTE,
    },
  };
}

export function usd(n: number): string {
  return `$${n.toFixed(7)}`;
}

export function formatManifest(m: Manifest): string[] {
  const lines: string[] = [];
  lines.push(`manifest ${m.requestId}  budget=${m.budget}  used=${m.used}  manifestVersion=${m.manifestVersion}`);
  lines.push(`  tokens ${m.tokenizer.exact ? "exact" : "estimated"} by ${m.tokenizer.id}`);
  lines.push(`  embedding ${m.embedding.provider}:${m.embedding.modelId} (${m.embedding.dimensions}d)`);
  for (const s of m.sections) lines.push(`  section ${s.name.padEnd(9)} budget=${String(s.budget).padStart(4)} used=${String(s.used).padStart(4)}`);
  lines.push(`  retrieval ${m.retrieval.method} (bm25 top ${m.retrieval.pathScores.bm25.toFixed(3)}, vector top ${m.retrieval.pathScores.vector.toFixed(3)}; requested ${m.retrieval.hybridRequested})`);
  lines.push(`  cache prefix-hit=${m.cache.prefixHitTokens} tok @${(m.cache.cacheHitRate * 100).toFixed(0)}% saves ${usd(m.cache.estimatedSavingsUsd)}`);
  lines.push(`  cost ${usd(m.cost.totalUsd)} = input ${usd(m.cost.inputUsd)} + cached ${usd(m.cost.cachedInputUsd)} + output ${usd(m.cost.outputUsd)}`);
  lines.push(`  adapter ${m.adapter.enabled ? `enabled (${m.adapter.hits} hits)` : "disabled (ledger retrieval)"}`);
  for (const i of m.items) {
    lines.push(`  in  ${i.memoryId} [${i.section}] pos=${i.position} score=${i.score.toFixed(3)} ${m.tokenizer.exact ? "" : "~"}${i.tokens}tok - ${i.reason}`);
  }
  for (const e of m.excluded) lines.push(`  out ${e.memoryId} [${e.reason}] - ${e.detail}`);
  return lines;
}

export type ManifestDiff = {
  a: { requestId: string; query: string; used: number; budget: number; costUsd: number };
  b: { requestId: string; query: string; used: number; budget: number; costUsd: number };
  delta: { usedTokens: number; costUsd: number; included: number; excluded: number };
  added: PackedItem[];
  removed: PackedItem[];
  kept: string[];
  excludedAdded: ExcludedItem[];
  excludedRemoved: ExcludedItem[];
};

export function diffManifests(a: Manifest, b: Manifest): ManifestDiff {
  const aIds = new Set(a.items.map((i) => i.memoryId));
  const bIds = new Set(b.items.map((i) => i.memoryId));
  const aEx = new Set(a.excluded.map((e) => `${e.memoryId}:${e.reason}`));
  const bEx = new Set(b.excluded.map((e) => `${e.memoryId}:${e.reason}`));
  return {
    a: { requestId: a.requestId, query: a.query, used: a.used, budget: a.budget, costUsd: a.cost.totalUsd },
    b: { requestId: b.requestId, query: b.query, used: b.used, budget: b.budget, costUsd: b.cost.totalUsd },
    delta: {
      usedTokens: b.used - a.used,
      costUsd: b.cost.totalUsd - a.cost.totalUsd,
      included: b.items.length - a.items.length,
      excluded: b.excluded.length - a.excluded.length,
    },
    added: b.items.filter((i) => !aIds.has(i.memoryId)),
    removed: a.items.filter((i) => !bIds.has(i.memoryId)),
    kept: a.items.filter((i) => bIds.has(i.memoryId)).map((i) => i.memoryId),
    excludedAdded: b.excluded.filter((e) => !aEx.has(`${e.memoryId}:${e.reason}`)),
    excludedRemoved: a.excluded.filter((e) => !bEx.has(`${e.memoryId}:${e.reason}`)),
  };
}
