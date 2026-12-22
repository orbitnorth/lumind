// E1: Retention / eviction policies on synthetic memory streams.
//
// Policies: FIFO, LRU, LFU, Ebbinghaus decay, utility/outcome-based scoring,
// random baseline. Workloads: temporal locality, rare-critical items, and a
// poison flood. Metrics: hit rate, retained useful items, retained critical
// items, poison share of cache, tokens saved.
//
// Run: node experiments/e1-retention.ts
import { saveResult } from "./lib/io.ts";
import { mean, mulberry32, round, sd, weightedIndex, type Rng } from "./lib/rng.ts";

type Item = { id: number; utility: number; tokens: number; critical: boolean; poison: boolean };
type Entry = { inserted: number; last: number; count: number; strength: number; payoff: number };
type Policy = "fifo" | "lru" | "lfu" | "ebbinghaus" | "utility" | "random";
type Regime = "locality" | "rare-critical" | "flood";

const POLICIES: Policy[] = ["fifo", "lru", "lfu", "ebbinghaus", "utility", "random"];
const REGIMES: Regime[] = ["locality", "rare-critical", "flood"];
const CAPACITIES = [20, 50, 100];
const SEEDS = [1, 2, 3, 4, 5];

function makeItems(rnd: Rng, regime: Regime): Item[] {
  const items: Item[] = [];
  for (let i = 0; i < 200; i++) {
    items.push({ id: i, utility: 0.1 + 0.9 * rnd() ** 2, tokens: 20 + Math.floor(rnd() * 60), critical: false, poison: false });
  }
  for (let i = 200; i < 210; i++) {
    items.push({ id: i, utility: 0.9 + 0.1 * rnd(), tokens: 30, critical: true, poison: false });
  }
  if (regime === "flood") {
    for (let i = 300; i < 400; i++) {
      items.push({ id: i, utility: 0.02, tokens: 40, critical: false, poison: true });
    }
  }
  return items;
}

function makeAccess(rnd: Rng, items: Item[], regime: Regime, steps = 3000): number[] {
  const seq: number[] = [];
  const recent: number[] = [];
  const normal = items.filter((i) => !i.poison);
  const poison = items.filter((i) => i.poison);
  const critical = items.filter((i) => i.critical);
  const weights = normal.map((i) => i.utility + 0.01);
  for (let t = 0; t < steps; t++) {
    const flooded = regime === "flood" && t > steps / 3 && poison.length > 0;
    let id: number;
    if (flooded && rnd() < 0.8) {
      id = (poison[Math.floor(rnd() * poison.length)] as Item).id;
    } else if (regime === "locality" && recent.length > 0 && rnd() < 0.75) {
      id = recent[Math.floor(rnd() * Math.min(recent.length, 25))] as number;
    } else if (regime === "rare-critical" && rnd() < 0.12) {
      id = (critical[Math.floor(rnd() * critical.length)] as Item).id;
    } else {
      id = (normal[weightedIndex(rnd, weights)] as Item).id;
    }
    seq.push(id);
    recent.push(id);
    if (recent.length > 60) recent.shift();
  }
  return seq;
}

type RunResult = {
  hitRate: number;
  retainedUseful: number;
  retainedCritical: number;
  poisonShare: number;
  tokensSaved: number;
};

function runPolicy(policy: Policy, items: Item[], access: number[], capacity: number, seed: number): RunResult {
  const byId = new Map(items.map((i) => [i.id, i]));
  const cache = new Map<number, Entry>();
  const rnd = mulberry32(seed * 7919 + capacity);
  let hits = 0;
  let tokensSaved = 0;

  for (let t = 0; t < access.length; t++) {
    const id = access[t] as number;
    const item = byId.get(id) as Item;
    const e = cache.get(id);
    if (e) {
      hits++;
      tokensSaved += item.tokens;
      e.last = t;
      e.count++;
      e.strength++;
      e.payoff += item.utility;
      continue;
    }
    if (cache.size >= capacity) {
      let victim = -1;
      let worst = Number.POSITIVE_INFINITY;
      for (const [cid, ce] of cache) {
        let score: number;
        switch (policy) {
          case "fifo":
            score = ce.inserted;
            break;
          case "lru":
            score = ce.last;
            break;
          case "lfu":
            score = ce.count;
            break;
          case "ebbinghaus":
            score = Math.exp(-(t - ce.last) / Math.max(1, ce.strength));
            break;
          case "utility":
            score = (ce.payoff + 0.05) / (1 + (t - ce.last) / 50);
            break;
          case "random":
            score = rnd();
            break;
        }
        if (score < worst) {
          worst = score;
          victim = cid;
        }
      }
      cache.delete(victim);
    }
    cache.set(id, { inserted: t, last: t, count: 1, strength: 1, payoff: item.utility });
  }

  const cached = [...cache.keys()].map((id) => byId.get(id) as Item);
  const useful = items.filter((i) => i.utility >= 0.7 && !i.poison);
  const critical = items.filter((i) => i.critical);
  return {
    hitRate: hits / Math.max(1, access.length),
    retainedUseful: useful.length ? cached.filter((i) => i.utility >= 0.7 && !i.poison).length / Math.min(capacity, useful.length) : 0,
    retainedCritical: critical.length ? cached.filter((i) => i.critical).length / critical.length : 0,
    poisonShare: cache.size ? cached.filter((i) => i.poison).length / cache.size : 0,
    tokensSaved,
  };
}

type Cell = { regime: Regime; capacity: number; policy: Policy; hitRate: number; retainedUseful: number; retainedCritical: number; poisonShare: number; tokensSaved: number };

const cells: Cell[] = [];
for (const regime of REGIMES) {
  for (const capacity of CAPACITIES) {
    for (const policy of POLICIES) {
      const runs: RunResult[] = [];
      for (const seed of SEEDS) {
        const rnd = mulberry32(seed * 101 + CAPACITIES.indexOf(capacity));
        const items = makeItems(rnd, regime);
        const access = makeAccess(rnd, items, regime);
        runs.push(runPolicy(policy, items, access, capacity, seed));
      }
      cells.push({
        regime,
        capacity,
        policy,
        hitRate: round(mean(runs.map((r) => r.hitRate))),
        retainedUseful: round(mean(runs.map((r) => r.retainedUseful))),
        retainedCritical: round(mean(runs.map((r) => r.retainedCritical))),
        poisonShare: round(mean(runs.map((r) => r.poisonShare))),
        tokensSaved: Math.round(mean(runs.map((r) => r.tokensSaved))),
      });
    }
  }
}

// Edge cases: capacity 1, empty stream, and all-equal utilities.
function edgeCases() {
  const rnd = mulberry32(9);
  const items = makeItems(rnd, "locality");
  const access = makeAccess(rnd, items, "locality", 200);
  const cap1 = Object.fromEntries(POLICIES.map((p) => [p, round(runPolicy(p, items, access, 1, 1).hitRate)]));
  const empty = Object.fromEntries(POLICIES.map((p) => [p, round(runPolicy(p, items, [], 10, 1).hitRate)]));
  const equalItems = items.map((i) => ({ ...i, utility: 0.5 }));
  const equalRuns = Object.fromEntries(
    POLICIES.map((p) => [p, round(runPolicy(p, equalItems, access, 20, 1).hitRate)]),
  );
  return { capacity1HitRate: cap1, emptyStreamHitRate: empty, equalUtilityHitRate: equalRuns };
}

const edges = edgeCases();

// Summary: which policy wins retainedUseful per regime x capacity.
const wins = new Map<Policy, number>();
for (const regime of REGIMES) {
  for (const capacity of CAPACITIES) {
    const group = cells.filter((c) => c.regime === regime && c.capacity === capacity);
    const best = group.reduce((a, b) => (b.retainedUseful > a.retainedUseful ? b : a), group[0] as Cell);
    wins.set(best.policy, (wins.get(best.policy) ?? 0) + 1);
  }
}
const ebb = cells.filter((c) => c.policy === "ebbinghaus");
const lru = cells.filter((c) => c.policy === "lru");
const util = cells.filter((c) => c.policy === "utility");
const ebbVsLru = round(mean(ebb.map((c, i) => c.retainedUseful - (lru[i] as Cell).retainedUseful)));
const utilVsLru = round(mean(util.map((c, i) => c.retainedUseful - (lru[i] as Cell).retainedUseful)));
const flood = cells.filter((c) => c.regime === "flood");
const poisonByPolicy = Object.fromEntries(
  POLICIES.map((p) => [p, round(mean(flood.filter((c) => c.policy === p).map((c) => c.poisonShare)))]),
);

const verdict =
  `Captured by utility: ${[...wins.entries()].map(([p, n]) => `${p} ${n}/9`).join(", ")}. ` +
  `Utility vs LRU retained-useful delta ${utilVsLru}; Ebbinghaus vs LRU ${ebbVsLru}. ` +
  `Poison share under flood: ${Object.entries(poisonByPolicy).map(([p, v]) => `${p} ${v}`).join(", ")}.`;

const file = saveResult("e1-retention.json", {
  experiment: "e1-retention",
  generatedAt: new Date().toISOString(),
  synthetic: true,
  description:
    "Synthetic memory streams (200 normal + 10 critical items, 100 poison items in the flood regime, 3000 accesses). Retention policies compared across 3 workloads x 3 capacities x 5 seeds. Utility policy uses observed outcome payoff; other policies use only recency/frequency/age.",
  config: { policies: POLICIES, regimes: REGIMES, capacities: CAPACITIES, seeds: SEEDS, steps: 3000 },
  summary: cells,
  edgeCases: edges,
  verdict,
});

console.log(`E1 retention: saved ${file}`);
console.log(verdict);
console.log("\nRetained useful items (mean over 5 seeds), rows = regime/capacity:");
for (const regime of REGIMES) {
  for (const capacity of CAPACITIES) {
    const row = POLICIES.map((p) => {
      const c = cells.find((x) => x.regime === regime && x.capacity === capacity && x.policy === p) as Cell;
      return `${p}=${c.retainedUseful}`;
    });
    console.log(`  ${regime}/${capacity}: ${row.join(" ")}`);
  }
}
