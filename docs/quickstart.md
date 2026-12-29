# Quickstart (local)

Get Lumind running in under 10 minutes, from a checkout:

```bash
git clone <repo> lumind && cd lumind
pnpm install
node packages/cli/src/cli.ts init --db ./memory.db
```

`init` creates the SQLite ledger at `./memory.db` and prints next steps. The CLI
commands (`init`, `inspect <id|query>`, `export`, `audit`) all take `--db <path>`.

## Record a memory

Use the SDK (Node 24+; type stripping, no build step):

```ts
import { createLumind } from "./packages/sdk/src/index.ts";

const lm = createLumind({ dbPath: "./memory.db" });

const { memory } = await lm.remember({
  content: "Customer prefers invoices by email.",
  scope: { userId: "u1" },
});

const packed = await lm.pack({
  query: "How should I invoice?",
  scope: { userId: "u1" },
  budgetTokens: 400,
});
console.log(packed.context); // assembled context for the query
console.log(packed.manifest.items, packed.manifest.excluded);

await lm.forget(memory.id, { reason: "customer request" });
lm.close();
```

## Inspect, export, audit

```bash
node packages/cli/src/cli.ts inspect <memory-id> --db ./memory.db
node packages/cli/src/cli.ts export --db ./memory.db --out ./export
node packages/cli/src/cli.ts audit --db ./memory.db
```

`inspect <id>` prints the full inspect report (memory, versions, edges, retrievals,
reviews, ledger). `export` writes `audit-bundle.json`, `ledger.jsonl` and
`memories.json` into `--out`. `audit` prints health, open reviews and projection
status.

Notes:
- The default embedder is a labelled hash stand-in; `lm.health()` reports
  `embedding.fallback: true` and a warning when that is active. Run
  `pnpm model:fetch` for the local ONNX embedder.
- Contradiction rules flag candidates for review; they never auto-merge.
