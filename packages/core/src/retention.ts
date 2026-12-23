// Utility-based retention with simulation.
//
// FINDINGS.md E1: utility-based retention won retained-useful in 9/9 regime x
// capacity cells, and Ebbinghaus decay was the worst policy under a poison
// flood (83.7% junk) because repeated junk accesses inflate "strength".
// So: retention is decided by utility + policy, never by decay. Recency is one
// weighted term (a display heuristic), and the frequency term is multiplied by
// quality so a flood of accesses to junk cannot buy retention.
// Simulate first, apply never automatically.

import type { SimulationReport } from "./types.ts";
import { defaultTokenizer, type Tokenizer } from "./tokenizer.ts";

export type RetentionItem = {
  id: string;
  content: string;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
  importance: number;
  quality: number;
  pinned?: boolean;
};

export type UtilityOptions = { halfLifeDays?: number };

const DAY = 86_400_000;

export function utilityScore(item: RetentionItem, nowIso: string, opts: UtilityOptions = {}): number {
  const halfLife = opts.halfLifeDays ?? 30;
  const now = Date.parse(nowIso);
  const reference = Date.parse(item.lastUsedAt ?? item.createdAt);
  const ageDays = Number.isFinite(reference) ? Math.max(0, (now - reference) / DAY) : 0;

  // Recency is ONE weighted term, not a decay policy.
  const recency = 2 ** (-ageDays / halfLife);
  // Frequency saturates and is gated by quality (the poison guard).
  const frequency = Math.min(1, Math.log1p(Math.max(0, item.useCount)) / Math.log1p(20));
  const usefulness = frequency * Math.max(0, Math.min(1, item.quality));
  const importance = Math.max(0, Math.min(1, item.importance));

  let score = 0.45 * recency + 0.35 * usefulness + 0.2 * importance;
  // Junk stays junk no matter how often it was read.
  if (item.quality < 0.3) score *= item.quality;
  if (item.pinned) score += 1;
  return score;
}

export function rankByUtility(items: readonly RetentionItem[], nowIso: string, opts: UtilityOptions = {}): RetentionItem[] {
  return [...items].sort((a, b) => {
    const d = utilityScore(b, nowIso, opts) - utilityScore(a, nowIso, opts);
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });
}

export function rankByFifo(items: readonly RetentionItem[]): RetentionItem[] {
  return [...items].sort((a, b) => {
    const d = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });
}

export function simulateRetention(
  items: readonly RetentionItem[],
  opts: { capacity: number; now: string; policy?: "utility" | "fifo"; halfLifeDays?: number; tokenizer?: Tokenizer },
): SimulationReport {
  const capacity = Math.max(0, opts.capacity);
  const now = opts.now;
  const tokenizer = opts.tokenizer ?? defaultTokenizer();
  const policy = opts.policy ?? "utility";
  const ranked = policy === "utility" ? rankByUtility(items, now, { halfLifeDays: opts.halfLifeDays }) : rankByFifo(items);
  const kept = ranked.slice(0, capacity);
  const dropped = ranked.slice(capacity);
  const utilityOf = (id: string) => {
    const item = items.find((i) => i.id === id);
    return item ? utilityScore(item, now, { halfLifeDays: opts.halfLifeDays }) : 0;
  };
  return {
    policy,
    capacity,
    candidates: items.length,
    wouldKeep: kept.map((i) => ({ id: i.id, utility: Number(utilityOf(i.id).toFixed(3)), content: i.content })),
    wouldForget: dropped.map((i) => ({
      id: i.id,
      content: i.content,
      utility: Number(utilityOf(i.id).toFixed(3)),
      lastUsedAt: i.lastUsedAt,
      reason:
        policy === "fifo"
          ? "older than the capacity cut (FIFO)"
          : "lowest utility among candidates (recency + gated frequency + importance)",
    })),
    tokensFreed: dropped.reduce((sum, i) => sum + tokenizer.count(i.content), 0),
  };
}

export function formatSimulation(report: SimulationReport): string[] {
  const lines = [
    `retention simulation (${report.policy}) capacity=${report.capacity} candidates=${report.candidates} tokensFreed=${report.tokensFreed}`,
  ];
  for (const k of report.wouldKeep) lines.push(`  keep   ${k.id} utility=${k.utility.toFixed(3)}  ${k.content}`);
  for (const f of report.wouldForget) lines.push(`  forget ${f.id} utility=${f.utility.toFixed(3)}  ${f.content}  (${f.reason})`);
  return lines;
}
