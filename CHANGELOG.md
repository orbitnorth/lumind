# Changelog

All notable changes to Lumind are documented here. Version numbers follow the
workspace `package.json` version (currently `0.2.1`).

## 0.2.1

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
