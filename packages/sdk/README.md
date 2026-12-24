# lumind

Inspectable, budgeted memory for AI agents. One package with the SDK, the core ledger and packer,
the adapters, and the MCP server binary.

[Website](https://lumind.si) · [Source](https://github.com/orbitnorth/lumind) · Apache-2.0

## Install

```bash
pnpm add lumind
# optional: the local ONNX embedder (falls back to a labelled hash embedding without it)
pnpm add @huggingface/transformers
```

Node 24+ is required.

## Use

```ts
import { createLumind } from "lumind";

const lm = createLumind({ dbPath: "./memory.db" });

const { memory } = await lm.remember({
  content: "Customer prefers invoices by email.",
  scope: { userId: "usr_42" },
  source: { kind: "chat", trust: "trusted" },
});

const packed = await lm.pack({ query: "How should I invoice?", scope: { userId: "usr_42" }, budgetTokens: 400 });
console.log(packed.context);
console.log(packed.manifest.items, packed.manifest.excluded);

await lm.forget(memory.id, { reason: "customer request" });
lm.close();
```

Adapters have their own subpaths:

```ts
import { createInMemoryAdapter } from "lumind/adapters";
import { createSqliteAdapter } from "lumind/adapters/sqlite";
import { createPgvectorAdapter } from "lumind/adapters/pgvector"; // requires `pg`
```

The MCP server is installed as `lumind-mcp`:

```bash
npx lumind-mcp --db ./memory.db
```

```json
{
  "mcpServers": {
    "lumind": { "command": "lumind-mcp", "args": ["--db", "./memory.db"] }
  }
}
```

## What is inside

- Append-only SQLite ledger with provenance, versions, reviews and retrieval log
- Policy-gated writes: scopes, TTL, PII masking, legal hold
- Dedupe (exact, MinHash, embedding) and contradiction review, never auto-merge
- Quota-first, placement-aware context packer with a manifest for every read
- Utility-based retention simulation and enforcement (`enforceRetention`, dry-run by default; legal-hold refusal)
- In-memory, SQLite, and pgvector adapters (`lumind/adapters/pgvector`, `pg` peer dep)
- SDK surface: `get`, `history`, `redact`, `health`, `export` (JSONL ledger stream), and `enforceRetention`
- Optional injected contradiction judge (`contradictionJudge`): review-only, rules prefilter first
- Versioned ledger schema (0.1.0 databases upgrade in place with a backup copy)
- MCP server: `memory_remember`, `memory_recall`, `memory_pack`, `memory_forget`, `memory_inspect`, `memory_review_list`, `memory_review_resolve`, `memory_health`, `memory_simulate_retention`, `memory_ledger`, plus prompts and resources

The ledger is the source of truth. Nothing destructive happens without an explicit call.

## License

Apache-2.0. See `LICENSE` and `NOTICE` in this package.
