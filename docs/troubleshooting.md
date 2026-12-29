# Troubleshooting

## Hash embedding fallback is active

When no embedder is configured, Lumind uses a labelled hash stand-in. Signs:

- `lm.health()` reports `embedding.fallback: true` and pushes a warning:
  "Hash embedding fallback is active ... Semantic retrieval quality is limited."
- Pack manifests record `embedding.fallback: true`.

Fix: run `pnpm model:fetch` to get the local ONNX embedder, or set
`LUMIND_EMBEDDING=local` (or pass `embedding: "local"` to `createLumind`).

## Single-writer limits

The SQLite ledger is single-process (`busy_timeout` set; one writer). Scope
filters push down to SQL, but ranking scans the active set in JS (no ANN index
in the ledger). Writes compare at most `limits.peerCandidates` same-scope peers
(default 200); a hit is reported on the result (`peerCapHit`) and in the
ledger, never silently.

## Projection drift

`verifyProjection()` compares the adapter projection against the SQLite
ledger (source of truth) and reports:

- `ok` - they match
- `missingInAdapter` - ledger memories missing from the adapter
- `forgottenInAdapter` - adapter entries for memories no longer in the ledger
- `missingInLedger` - adapter entries with no ledger memory
- `mismatched` - same id, different content/versions

Use `reindexAdapter({ scope, dryRun, prune })` to repair (dry-run first), or
check `auditBundle()` output for a snapshot to diff over time.
