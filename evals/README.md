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
$env:LUMIND_EVAL_ANSWERER="openai"              # use LLM to answer
$env:LUMIND_EVAL_JUDGE="openai"               # optional: LLM-as-judge (YES/NO)

# optional
$env:LUMIND_EVAL_MODEL="gpt-4o-mini"          # default
$env:LUMIND_EVAL_BASE_URL="https://api.openai.com/v1"  # any OpenAI-compatible endpoint
```

The harness only calls the network when `LUMIND_EVAL_ANSWERER`/`LUMIND_EVAL_JUDGE`
are set to `openai`. Without an API key it fails loudly (no silent fallback).

### Provider keys (explicit names)

Keys are read from explicit, provider-specific variables (no shared name).
Set the ones you have; the harness picks the matching key:

- `OPENROUTER_API_KEY` (also `OPENROUTER_BASE_URL`, `OPENROUTER_MODEL`)
- `GROQ_API_KEY` (also `GROQ_BASE_URL`, `GROQ_MODEL`)
- `GEMINI_API_KEY` (also `GEMINI_BASE_URL`, `GEMINI_MODEL`)
- `VASTAI_API_KEY` (also `VASTAI_BASE_URL`, `VASTAI_MODEL`) for Vast.ai / Open WebUI / Ollama endpoints
- `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `LUMIND_EVAL_API_KEY` for direct OpenAI-compatible endpoints

Select providers with `LUMIND_EVAL_PROVIDER`:

- `openrouter|groq|gemini|deepseek|openai|vastai` (comma list for alternation)
- `auto` or `all`: try every provider that has a key, in order
- `LUMIND_EVAL_PROVIDER` also accepts a comma list to alternate when one provider fails (auth/model/404 errors fall back to the next).

With `LUMIND_EVAL_PROVIDER=auto`, the harness tries providers in order and
falls back on 401/403/404/model errors. With a single provider, no fallback.

Examples:

```bash
# one provider only
$env:LUMIND_EVAL_PROVIDER="gemini"
$env:GEMINI_API_KEY="..."
$env:GEMINI_MODEL="gemini-3.5-flash-lite"

# try all configured providers in order
$env:LUMIND_EVAL_PROVIDER="auto"
```

## LongMemEval setup (manual)

1. Download the dataset yourself (license/terms are yours to accept):
   - https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned (cleaned)
   - https://github.com/xiaowu0162/LongMemEval
2. Place the JSON file under `evals/data/` (git-ignored), e.g. `evals/data/longmemeval_oracle.json`.
3. Run: `pnpm eval -- --suite longmemeval-s --data evals/data/longmemeval_oracle.json --limit 20 --systems lumind,full-context,bm25 --out evals/reports/longmemeval-s-smoke`

Reports land in `evals/reports/<suite>/report.md` (git-ignored except the
checked-in fixture report).
## Frozen benchmark commands (P0)

Use the same slice/budget for comparisons. Default judge: containment/fairer (LUMIND_EVAL_JUDGE=off unless set). Report accuracy, gold-in-context, mean tokens, p95.

```powershell
$env:LUMIND_EVAL_PROVIDER="deepseek"; $env:LUMIND_EVAL_ANSWERER="openai"; $env:LUMIND_EVAL_JUDGE="off"; $env:LUMIND_EVAL_PACK_BUDGET="4000"
node --env-file=.env evals/run.ts -- --suite longmemeval-s --data evals/data/longmemeval_oracle.json --limit 20  --systems lumind,full-context --out evals/reports/longmemeval-20
node --env-file=.env evals/run.ts -- --suite longmemeval-s --data evals/data/longmemeval_oracle.json --limit 30  --systems lumind,full-context --out evals/reports/longmemeval-30
node --env-file=.env evals/run.ts -- --suite longmemeval-s --data evals/data/longmemeval_oracle.json --limit 50  --systems lumind,full-context --out evals/reports/longmemeval-50
node --env-file=.env evals/run.ts -- --suite longmemeval-s --data evals/data/longmemeval_oracle.json --limit 100 --systems lumind,full-context,bm25 --out evals/reports/longmemeval-100
```

Debug failures (gold-in-context but wrong vs retrieval miss):
```bash
node evals/dump-failures.ts --report evals/reports/longmemeval-20/answers/lumind
```

## Standard eval workflow & release gate

Standard local workflow:
- **Build distractor haystacks:** `pnpm eval:haystack` (`evals/build-haystack.ts`) builds multi-session haystack datasets from local oracle/session files.
- **Oracle regression guardrail:** `pnpm eval:guardrail` (`evals/guardrail.ts`) checks exact `has_answer` turn recall (`inPack`, `inDigest`), mean tokens, and p95 pack latency against `evals/baselines/oracle-guardrail.json`.
- **Haystack / LoCoMo runs:** pass `--suite longmemeval-s` or `--suite locomo` with `--data <path>`, `--stratified`, `--answer-style auto|strict|preference|compose`, and `--systems lumind`.
- **Failure triage:** `node evals/dump-failures.ts --report <out>/answers/lumind` splits failures into `goldInContextButWrong` vs `retrievalMiss`.

Single release-gate command (typecheck + tests + oracle guardrail + 12-case haystack hash smoke):
```bash
pnpm eval:release-gate
```

Checked-in baselines under `evals/baselines/`:
- `oracle-guardrail.json` — 30-case stratified oracle baseline (`57/57` `inPack`, `47/57` `inDigest`).
- `haystack-18-hash-baseline.json` — historical 18-case distractor haystack hash baseline (`27/37` `inPack`).

Decision rule after an external 30–50 case run (LongMemEval-S cleaned or LoCoMo):
- **~70%+ with high gold-in-context:** tag/publish as validated release.
- **Below target:** run `evals/dump-failures.ts` to split `retrievalMiss` vs `goldInContextButWrong` and fix only the dominant failure class (avoid noisy heuristics).
