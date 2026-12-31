# Changelog

All notable changes to Lumind are documented here. Version numbers follow the
workspace `package.json` version (currently `1.0.0`).

## Unreleased

### Added
- Hosted beta (`apps/hosted`, `pnpm hosted`): multi-tenant control plane on
  Postgres with Row-Level Security, hashed scoped API keys with caching,
  per-project ledgers with per-agent write attribution, REST API delegating
  to the existing inspector handlers, remote MCP over HTTP with the same 16
  tools, usage metering with idempotency + quotas (80% warnings, hard caps),
  Stripe Billing Meter forwarding seam, project erasure, and a hosted
  dashboard at `/app`. The local SDK remains free forever.

## 1.0.0

First stable release. Consolidates everything since 0.3.0 behind the same
zero-network-by-default, append-only-ledger guarantees.

### Added
- Deterministic query decomposition with multi-query RRF fusion in `pack()`
  (optional injected `queryDecomposer`; disable with `decompose: "off"`).
- Pluggable local ONNX embedding models (`embeddingModel` /
  `LUMIND_EMBEDDING_MODEL`, e.g. `Xenova/bge-small-en-v1.5`,
  `Xenova/bge-base-en-v1.5`) with query-only prefixes via `embedQueries()`.
- Optional second-stage reranker: local ONNX cross-encoder (`reranker: "local"`,
  raw-logit scoring) or a caller-supplied callback; off by default, fail-closed.
- Opt-in LLM atomic fact distillation on write (`memoryDistiller`): distilled
  child memories linked via `derived_from` + `distilled_from` edges (schema
  migration adds `derived_from`); raw turns are never modified, and forgetting
  a parent cascades to its distilled children. Collapsing raw parents in packs
  is opt-in (`collapseDistilledParents`).
- Session observer (`sessionObserver` + `observeSession()`): dense,
  date-grounded per-session observation memories linked via
  `summarizes_session`, with deterministic UTC relative-date anchors so LLMs
  copy dates verbatim instead of doing weekday math.
- Eval harness flags: `--decompose`, `--rerank`, `--embedding-model`,
  `--distill`, `--observe`.

### Changed
- Key Facts digest: speaker-prefix greetings and chat filler filtered, short
  factual sentences kept, highest-scoring sentence per memory ranked first;
  pure sign-offs dropped at pack time (temporal closers protected);
  last/next month and year render at month/year precision.
- BM25 and term matching gain derivational stemming
  (`collection↔collect`, `investment↔invest`) with stopword exclusions.

### Fixed
- PII phone matcher no longer redacts ISO/calendar dates.
- Local ONNX reranker reads raw logits (text-classification softmax collapsed
  single-logit MS-MARCO scores to 1.0).
- Release guardrail now also gates on `inDigest` regression, not only `inPack`.

## 0.3.0

### Added
- CLI (`packages/cli`): `init`, `inspect <id|query>`, `export`, `audit`
  (exports `audit-bundle.json`, `ledger.jsonl`, `memories.json`).
- MCP server optional auth: set `LUMIND_MCP_API_KEY`; requests must carry
  `"auth":"<token>"` in params (or top-level `auth`).
- Docs: `docs/quickstart.md` (5-minute local setup), `docs/debug-tutorial.md`
  ("Why did my agent say this?"), `docs/troubleshooting.md` (hash embedding
  fallback, single-writer limits, projection drift).
- Eval harness provider support: explicit key vars (`OPENROUTER_API_KEY`,
  `GROQ_API_KEY`, `GEMINI_API_KEY`, `VASTAI_API_KEY`), per-provider
  `*_BASE_URL`/`*_MODEL` vars, and `LUMIND_EVAL_PROVIDER` selection with
  alternation/fallback.
- Tests: CLI (init/inspect/export/audit), MCP auth gate.

### Changed
- Contradiction rules improved for value-slot cases (schedule/plan/owner/
  timezone) while staying review-only; aspect false positives are avoided.
- Hash embedding fallback / embedder visibility surfaced in `HealthReport`,
  `health()` warnings and manifests.

### Fixed
- README drift: test count, MCP tool count, version claims.
