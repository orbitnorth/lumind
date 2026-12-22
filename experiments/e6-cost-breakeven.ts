// E6: Cost model and break-even vs full context.
//
// This is a MODEL, not a vendor price measurement: token counts are exact
// under the stated assumptions, prices are parameters ($3/M input, $15/M
// output by default). Sweeps history growth, retrieval size, prompt caching
// and extraction cost, and reports the break-even turn.
//
// Run: node experiments/e6-cost-breakeven.ts
import { saveResult } from "./lib/io.ts";
import { round } from "./lib/rng.ts";

type Config = { turnTokens: number; retrievalTokens: number; cache: boolean; extraction: number };

const P_IN = 3 / 1e6;
const P_OUT = 15 / 1e6;
const SYSTEM_TOKENS = 300;

function perTurnFull(n: number, cfg: Config): number {
  // Reading the whole history at turn n (n turns have happened).
  const history = n * cfg.turnTokens;
  if (!cfg.cache) return history * P_IN;
  // 90% of the prefix is cached at 0.1x, the new turn is written at 1.25x.
  const cached = Math.max(0, history - cfg.turnTokens);
  return cached * 0.1 * P_IN + cfg.turnTokens * 1.25 * P_IN;
}

function perTurnMemory(n: number, cfg: Config): number {
  // Extraction runs on the new turn: input turnTokens, output 25% of that.
  const write = cfg.extraction * (cfg.turnTokens * P_IN + 0.25 * cfg.turnTokens * P_OUT);
  // Read: system + retrieved memory. Assume the system prompt is cacheable.
  const read = cfg.cache ? SYSTEM_TOKENS * 0.1 * P_IN + cfg.retrievalTokens * P_IN : (SYSTEM_TOKENS + cfg.retrievalTokens) * P_IN;
  return write + read;
}

function cumulative(cfg: Config, maxTurns = 400): { full: number[]; memory: number[] } {
  const full: number[] = [0];
  const memory: number[] = [0];
  for (let n = 1; n <= maxTurns; n++) {
    full.push((full[n - 1] as number) + perTurnFull(n, cfg));
    memory.push((memory[n - 1] as number) + perTurnMemory(n, cfg));
  }
  return { full, memory };
}

function breakEven(cfg: Config): number | null {
  const { full, memory } = cumulative(cfg);
  for (let n = 1; n < full.length; n++) if ((memory[n] as number) < (full[n] as number)) return n;
  return null;
}

const configs: Config[] = [];
for (const turnTokens of [50, 150, 400]) {
  for (const retrievalTokens of [300, 800, 2000]) {
    for (const cache of [false, true]) {
      for (const extraction of [0, 0.25]) {
        configs.push({ turnTokens, retrievalTokens, cache, extraction });
      }
    }
  }
}

const rows = configs.map((cfg) => {
  const be = breakEven(cfg);
  const { full, memory } = cumulative(cfg);
  const at = (arr: number[], n: number) => round((arr[n] as number) * 1000, 2); // in $/1000 queries
  return {
    ...cfg,
    breakEvenTurn: be,
    fullCostPer1kAt100: at(full, 100),
    memoryCostPer1kAt100: at(memory, 100),
    savingPctAt100: round((1 - (memory[100] as number) / (full[100] as number)) * 100, 1),
    fullCostPer1kAt400: at(full, 400),
    memoryCostPer1kAt400: at(memory, 400),
  };
});

const withCache = rows.filter((r) => r.cache);
const noCache = rows.filter((r) => !r.cache);
const beValues = (rs: typeof rows) => rs.map((r) => r.breakEvenTurn).filter((x): x is number => x !== null);
const never = (rs: typeof rows) => rs.filter((r) => r.breakEvenTurn === null).length;

const verdict =
  `Without prompt caching, memory breaks even at turn ${Math.min(...beValues(noCache))}-${Math.max(...beValues(noCache))} (median ${beValues(noCache).sort((a, b) => a - b)[Math.floor(beValues(noCache).length / 2)]}); ` +
  `with caching, ${withCache.length - never(withCache)}/${withCache.length} configs break even within 400 turns. ` +
  `At 100 turns the memory saving ranges ${Math.min(...rows.map((r) => r.savingPctAt100))}% to ${Math.max(...rows.map((r) => r.savingPctAt100))}% across configs. ` +
  "MODEL ONLY: prices are parameters, not vendor quotes.";

const file = saveResult("e6-cost-breakeven.json", {
  experiment: "e6-cost-breakeven",
  generatedAt: new Date().toISOString(),
  synthetic: true,
  description:
    "Explicit cost model: full context reads grow with history; memory pays extraction at write time plus a fixed retrieval read. Prices are parameters ($3/M in, $15/M out). Prompt-cache variant charges 0.1x for cached prefix and 1.25x for cache writes.",
  config: { pIn: P_IN, pOut: P_OUT, systemTokens: SYSTEM_TOKENS, maxTurns: 400, sweep: { turnTokens: [50, 150, 400], retrievalTokens: [300, 800, 2000], cache: [false, true], extraction: [0, 0.25] } },
  rows,
  verdict,
});

console.log(`E6 cost: saved ${file}`);
console.log(verdict);
console.log("\nconfig (turn/retr/cache/extr) -> break-even, saving% at 100 turns");
for (const r of rows) console.log(`  ${r.turnTokens}/${r.retrievalTokens}/${r.cache ? "cache" : "raw"}/${r.extraction} -> ${r.breakEvenTurn ?? "never"} , ${r.savingPctAt100}%`);
