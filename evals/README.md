# Evals

One-command harness (EVAL-1). It always reports a full-context baseline
alongside `lumind` and `bm25`, records the embedder/tokenizer in every
report, and writes per-question files to `answers/<system>/` so any number
can be audited.

```bash
pnpm eval -- --suite fixture
pnpm eval -- --suite longmemeval-s --data ./evals/data/longmemeval_oracle.json --limit 20 --out evals/reports/longmemeval-s-smoke
```

- `fixture` is a built-in synthetic smoke suite (8 questions). It verifies
  the plumbing only - never quote it as a benchmark result.
- `longmemeval-s`, `longmemeval-mini` and `file` read a JSON/JSONL file you
  supply with `--data` (one `{question, answer, contexts}` per line/object;
  common aliases accepted, including LongMemEval `haystack_sessions`). Nothing
  is downloaded by the harness; check the dataset license and obtain it
  yourself.
- `--limit N` runs only the first N cases (useful for a cheap smoke run).

## Real-model answerer / judge (env-gated, optional)

Default mode is offline (no network): an extractive stand-in answerer and
normalized gold-containment correctness. Cost is reported as not measured.

To run with a real model (OpenAI-compatible chat completions endpoint), set:

```bash
# required for real model mode
$env:OPENAI_API_KEY="..."                      # or LUMIND_EVAL_API_KEY
$env:LUMIND_EVAL_ANSWERER="openai"              # use LLM to answer
$env:LUMIND_EVAL_JUDGE="openai"                 # optional: LLM-as-judge (YES/NO)

# optional
$env:LUMIND_EVAL_MODEL="gpt-4o-mini"            # default
$env:LUMIND_EVAL_BASE_URL="https://api.openai.com/v1"  # any OpenAI-compatible endpoint
```

The harness only calls the network when `LUMIND_EVAL_ANSWERER`/`LUMIND_EVAL_JUDGE`
are set to `openai`. Without an API key it fails loudly (no silent fallback).

## LongMemEval setup (manual)

1. Download the dataset yourself (license/terms are yours to accept):
   - https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned (cleaned)
   - https://github.com/xiaowu0162/LongMemEval
2. Place the JSON file under `evals/data/` (git-ignored), e.g. `evals/data/longmemeval_oracle.json`.
3. Run: `pnpm eval -- --suite longmemeval-s --data evals/data/longmemeval_oracle.json --limit 20 --systems lumind,full-context,bm25 --out evals/reports/longmemeval-s-smoke`

Reports land in `evals/reports/<suite>/report.md` (git-ignored except the
checked-in fixture report).