# Lumind experiments

Small, dependency-light TypeScript scripts that test the decision-relevant claims from
`research/agent-memory-lumind/` empirically. They run directly on Node 26's native TypeScript
type stripping. **No install is required.**

## How to run

```bash
cd saas/lumind
node experiments/run-all.ts          # all experiments
node experiments/e1-retention.ts     # or one at a time
```

Each script writes `results/<name>.json` with its configuration, per-configuration numbers,
edge cases and a one-line verdict. Runs are seeded and deterministic: the same seed produces
the same file. `pnpm exp` / `pnpm exp:<name>` are aliases if you prefer pnpm.

## Data provenance

- **All data is synthetic and generated in-code.** There is no offline copy of LoCoMo,
  LongMemEval or MemoryAgentBench in this workspace, so no public subset was used. Every result
  file sets `"synthetic": true`.
- **Embeddings are a stand-in.** E2, E3 and E5 use a deterministic hashed word + char-4gram
  vector, not a neural embedding model. Treat dense-retrieval numbers as a floor, not a
  forecast of a real embedding model.
- **Reader accuracy in E5 is simulated**, from a disclosed U-shape position model plus a length
  penalty, calibrated loosely to Lost-in-the-Middle and context-rot findings. Needle inclusion
  and token counts are measured exactly.
- **E6 is a cost model**, not vendor pricing. Prices are parameters ($3/M input, $15/M output).

## Experiments

| # | File | What it tests | Variations |
| - | ---- | ------------- | ---------- |
| E1 | `e1-retention.ts` | FIFO vs LRU vs LFU vs Ebbinghaus vs utility-based vs random retention | 3 workloads x 3 capacities x 5 seeds; capacity-1, empty stream, equal-utility edges |
| E2 | `e2-retrieval.ts` | BM25 vs vector vs RRF hybrid vs rerank vs MMR (0.5/0.6/0.7) | 45 labeled queries, 4 query types, k = 3/5/10; typo and no-match edges |
| E3 | `e3-dedupe.ts` | Exact hash vs MinHash thresholds vs embedding cosine vs cascade | 4 thresholds each, 450 records, 50 exact + 50 near + 50 semantic dups + 25 trap pairs |
| E4 | `e4-contradiction.ts` | Surface rules vs rules + embedding gate vs structured triples | 36 crafted cases (14 contradiction, 10 update, 8 compatible, 4 temporal); LLM arm untested |
| E5 | `e5-context-packing.ts` | Budgeted packing: top-k vs MMR vs quota sections; placement start/middle/end | 4 budgets, 4 decoy counts; simulated reader |
| E6 | `e6-cost-breakeven.ts` | Break-even of memory vs full context | 3 history sizes x 3 retrieval sizes x cache on/off x extraction cost on/off |

## Honest limits

- Synthetic corpora are cleaner than real memory logs; effects are directional.
- Small n: 5 seeds in E1, one corpus in E2/E3, 36 cases in E4, one haystack family in E5.
- E4's "LLM check" arm could not be run offline. It is recorded as untested rather than approximated.
- No experiment calls an external service, installs anything, or spends money.
