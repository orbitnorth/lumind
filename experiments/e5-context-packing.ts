// E5: Context packing under token budgets with needle-style tests.
//
// Haystack of ~120-token memory items; one needle answers the query; decoys
// share the query's words. Strategies: full context, relevance top-k, MMR,
// quota-based sections. Placement variants move the needle to start/middle/end.
// Measured: needle inclusion, tokens, cost. SIMULATED: reader accuracy from a
// disclosed position-sensitivity + length-penalty model (not a real LLM).
//
// Run: node experiments/e5-context-packing.ts
import { saveResult } from "./lib/io.ts";
import { mean, mulberry32, round, type Rng } from "./lib/rng.ts";
import { cosine, embed, tokenEstimate } from "./lib/text.ts";

type Item = { id: number; text: string; tokens: number; kind: "needle" | "decoy" | "pinned" | "normal"; createdAt: number };

const VOCAB = ("alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu").split(" ");
const TOPICS = ["deployment", "billing", "support", "analytics", "security", "onboarding", "pricing", "mobile", "database", "email"];

function filler(rnd: Rng, chars: number): string {
  let s = "";
  while (s.length < chars) {
    s += `${VOCAB[Math.floor(rnd() * VOCAB.length)]} ${VOCAB[Math.floor(rnd() * VOCAB.length)]} ${TOPICS[Math.floor(rnd() * TOPICS.length)]} note ${Math.floor(rnd() * 1000)}. `;
  }
  return s.slice(0, chars);
}

function makeHaystack(rnd: Rng, decoys: number): Item[] {
  const items: Item[] = [];
  let id = 0;
  const needleText = "Vault 7 access code: KIWI-42. This code rotates every quarter and is stored in the secure clipboard for the facilities team.";
  items.push({ id: id++, text: needleText, tokens: tokenEstimate(needleText), kind: "needle", createdAt: 100 });
  const codes = ["PLUM-11", "CORAL-7", "SLATE-3", "AMBER-9", "ONYX-5", "JADE-8"];
  for (let d = 0; d < decoys; d++) {
    const code = codes[d % codes.length] as string;
    const text = `Vault 7 access code: ${code} (archived copy ${d}). This code rotates every quarter and is stored in the secure clipboard for the facilities team.`;
    items.push({ id: id++, text, tokens: tokenEstimate(text), kind: "decoy", createdAt: 100 - d });
  }
  for (let p = 0; p < 20; p++) {
    const text = `Pinned fact ${p}: the ${TOPICS[p % TOPICS.length]} owner is ${VOCAB[p]}. ${filler(rnd, 380)}`;
    items.push({ id: id++, text, tokens: tokenEstimate(text), kind: "pinned", createdAt: 50 + p });
  }
  for (let n = 0; n < 200; n++) {
    const text = `Memory item ${n}: ${filler(rnd, 470)}`;
    items.push({ id: id++, text, tokens: tokenEstimate(text), kind: "normal", createdAt: 200 + n });
  }
  return items;
}

function mmrSelect(order: number[], items: Item[], vecs: Map<number, Float64Array>, budget: number, lambda = 0.6): number[] {
  const selected: number[] = [];
  let used = 0;
  const pool = [...order];
  while (pool.length > 0) {
    let best = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const id of pool) {
      const v = vecs.get(id) as Float64Array;
      const rel = 1 - order.indexOf(id) / order.length;
      let maxSim = 0;
      for (const s of selected) maxSim = Math.max(maxSim, cosine(v, vecs.get(s) as Float64Array));
      const score = lambda * rel - (1 - lambda) * maxSim;
      if (score > bestScore) {
        bestScore = score;
        best = id;
      }
    }
    const t = (items[best] as Item).tokens;
    if (used + t > budget) break;
    selected.push(best);
    used += t;
    pool.splice(pool.indexOf(best), 1);
  }
  return selected;
}

function quotaPack(order: number[], items: Item[], budget: number): number[] {
  const out: number[] = [];
  let used = 0;
  const sections: { share: number; ids: number[] }[] = [
    { share: 0.1, ids: items.filter((i) => i.kind === "pinned").map((i) => i.id) },
    { share: 0.7, ids: order.filter((id) => (items[id] as Item).kind !== "pinned") },
    { share: 0.2, ids: [...items].sort((a, b) => b.createdAt - a.createdAt).map((i) => i.id) },
  ];
  const seen = new Set<number>();
  for (const s of sections) {
    const cap = Math.floor(budget * s.share);
    let sectUsed = 0;
    for (const id of s.ids) {
      const t = (items[id] as Item).tokens;
      if (seen.has(id) || sectUsed + t > cap || used + t > budget) continue;
      out.push(id);
      seen.add(id);
      sectUsed += t;
      used += t;
    }
  }
  // Give leftover to relevance order.
  for (const id of order) {
    const t = (items[id] as Item).tokens;
    if (seen.has(id) || used + t > budget) continue;
    out.push(id);
    seen.add(id);
    used += t;
  }
  return out;
}

// SIMULATED reader: position reliability (U-shape) times length penalty.
// Disclosed as a model, calibrated loosely to Lost-in-the-Middle/context-rot.
function simulatedAccuracy(positionFraction: number, tokens: number): number {
  const pos = 0.6 + 0.35 * Math.max(Math.exp(-positionFraction / 0.12), Math.exp(-(1 - positionFraction) / 0.12));
  const len = 1 / (1 + 0.12 * Math.log2(Math.max(1000, tokens) / 1000));
  return pos * len;
}

const query = "What is the access code for vault 7?";
const qv = embed(query);
const BUDGETS = [1000, 2000, 4000, 8000];
const DECOYS = [0, 10, 30, 100];
const PLACEMENTS = ["start", "middle", "end"] as const;
const rows: Record<string, unknown>[] = [];

for (const decoys of DECOYS) {
  const items = makeHaystack(mulberry32(77 + decoys), decoys);
  const vecs = new Map(items.map((i) => [i.id, embed(i.text)]));
  const order = items.map((i) => i.id).sort((a, b) => cosine(qv, vecs.get(b) as Float64Array) - cosine(qv, vecs.get(a) as Float64Array));
  const needleId = items.find((i) => i.kind === "needle")!.id;
  const needleRank = order.indexOf(needleId) + 1;
  const fullTokens = items.reduce((a, i) => a + i.tokens, 0);
  rows.push({ strategy: "full", budget: "unbounded", decoys, placement: "natural", needleRank, included: true, tokens: fullTokens, costUsd: round((fullTokens * 3) / 1e6, 5), simAccuracy: round(simulatedAccuracy(needleRank / items.length, fullTokens)) });

  for (const budget of BUDGETS) {
    const packs: Record<string, number[]> = {
      topk: (() => {
        const out: number[] = [];
        let used = 0;
        for (const id of order) {
          const t = (items[id] as Item).tokens;
          if (used + t <= budget) {
            out.push(id);
            used += t;
          }
        }
        return out;
      })(),
      mmr: mmrSelect(order, items, vecs, budget),
      quota: quotaPack(order, items, budget),
    };
    for (const [strategy, pack] of Object.entries(packs)) {
      const included = pack.includes(needleId);
      const tokens = pack.reduce((a, id) => a + (items[id] as Item).tokens, 0);
      rows.push({ strategy, budget, decoys, placement: "natural", needleRank, included, tokens, costUsd: round((tokens * 3) / 1e6, 5), simAccuracy: included ? round(simulatedAccuracy(pack.indexOf(needleId) / pack.length, tokens)) : 0 });
      for (const placement of PLACEMENTS) {
        const placed = pack.filter((id) => id !== needleId);
        if (!included) continue; // placement only tested when selected
        const pos = placement === "start" ? 0 : placement === "middle" ? Math.floor(placed.length / 2) : placed.length;
        placed.splice(pos, 0, needleId);
        const t2 = placed.reduce((a, id) => a + (items[id] as Item).tokens, 0);
        rows.push({ strategy, budget, decoys, placement, needleRank, included, tokens: t2, costUsd: round((t2 * 3) / 1e6, 5), simAccuracy: round(simulatedAccuracy(pos / placed.length, t2)) });
      }
    }
  }
}

// Edge cases: budget smaller than one item; empty haystack.
const tinyItems = makeHaystack(mulberry32(5), 0);
const tinyBudget = 50;
const tinyPack = tinyItems.filter((i) => i.tokens <= tinyBudget).map((i) => i.id);
const emptyTokens = tinyPack.reduce((a, id) => a + (tinyItems[id] as Item).tokens, 0);

const byKey = (strategy: string, budget: number | string) =>
  rows.filter((r) => r.strategy === strategy && r.budget === budget && r.placement === "natural");
const meanAcc = (strategy: string, budget: number | string) => round(mean(byKey(strategy, budget).map((r) => r.simAccuracy as number)));
const inclusionRate = (strategy: string, budget: number) => round(mean(byKey(strategy, budget).map((r) => (r.included ? 1 : 0))));

const placementEffect = Object.fromEntries(
  PLACEMENTS.map((p) => [p, round(mean(rows.filter((r) => r.placement === p).map((r) => r.simAccuracy as number)))]),
);

const verdict =
  `Needle inclusion by budget: ${BUDGETS.map((b) => `${b}: topk ${inclusionRate("topk", b)}, mmr ${inclusionRate("mmr", b)}, quota ${inclusionRate("quota", b)}`).join("; ")}. ` +
  `Simulated accuracy at ${BUDGETS[0]}: full ${meanAcc("full", "unbounded")}, topk ${meanAcc("topk", BUDGETS[0] as number)}, quota ${meanAcc("quota", BUDGETS[0] as number)}. ` +
  `Placement effect (simulated): ${PLACEMENTS.map((p) => `${p} ${placementEffect[p]}`).join(", ")}. ` +
  "Reader accuracy is SIMULATED from a disclosed position/length model, not measured on an LLM.";

const file = saveResult("e5-context-packing.json", {
  experiment: "e5-context-packing",
  generatedAt: new Date().toISOString(),
  synthetic: true,
  description:
    "220-item haystack of ~120-token memory items, one needle, 0/10/30 near-duplicate decoys. Budgets 2k/4k/8k tokens. Measured: needle inclusion, tokens, cost. Simulated: reader accuracy under a disclosed U-shape position + length-penalty model.",
  config: { query, budgets: BUDGETS, decoys: DECOYS, placements: PLACEMENTS, readerModel: "SIMULATED: pos=0.60+0.35*max(exp(-p/0.12),exp(-(1-p)/0.12)); len=1/(1+0.12*log2(tokens/1000))" },
  rows,
  summary: {
    inclusion: Object.fromEntries(BUDGETS.map((b) => [b, { topk: inclusionRate("topk", b), mmr: inclusionRate("mmr", b), quota: inclusionRate("quota", b) }])),
    simulatedAccuracy: Object.fromEntries(BUDGETS.map((b) => [b, { topk: meanAcc("topk", b), mmr: meanAcc("mmr", b), quota: meanAcc("quota", b), full: meanAcc("full", "unbounded") }])),
    placementEffect,
  },
  edgeCases: { tinyBudgetItems: tinyPack.length, tinyBudgetTokens: emptyTokens },
  verdict,
});

console.log(`E5 context packing: saved ${file}`);
console.log(verdict);
