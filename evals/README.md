# Evals

One-command harness (EVAL-1). It always reports a full-context baseline
alongside `lumind` and `bm25`, records the embedder/tokenizer in every
report, and writes per-question files to `answers/<system>/` so any number
can be audited.

```bash
pnpm eval --suite fixture
pnpm eval --suite longmemeval-s --data ./longmemeval.jsonl --out evals/reports/longmemeval-s
```

- `fixture` is a built-in synthetic smoke suite (8 questions). It verifies
  the plumbing only — never quote it as a benchmark result.
- `longmemeval-s`, `longmemeval-mini` and `file` read a JSONL/JSON file you
  supply with `--data` (one `{question, answer, contexts}` per line; common
  aliases accepted). Nothing is downloaded; check the dataset license and
  convert it yourself.
- The answerer is an offline extractive stand-in (largest content-word
  overlap), not an LLM, and cost is reported as not measured. A real-model
  answerer would need explicit keys and is out of scope for this harness.

Reports land in `evals/reports/<suite>/report.md` (git-ignored except the
checked-in fixture report).
