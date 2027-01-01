<h1 align="center">Lumind</h1>

<p align="center">
  <strong>Inspectable, budgeted memory for AI agents.</strong><br/>
  An append-only ledger, a context compiler with a manifest for every read, and an MCP server.
  Local-first TypeScript, with direct Postgres and hosted modes.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/lumind"><img alt="npm" src="https://img.shields.io/npm/v/lumind?color=7c6cf0" /></a>
  <a href="#tests"><img alt="tests" src="https://img.shields.io/badge/tests-122%20passing-brightgreen" /></a>
  <a href="#license-and-open-core"><img alt="license" src="https://img.shields.io/badge/license-Apache--2.0-blue" /></a>
  <a href="#quickstart"><img alt="node" src="https://img.shields.io/badge/node-%3E%3D24-informational" /></a>
  <a href="#mcp-server"><img alt="MCP" src="https://img.shields.io/badge/MCP-stdio-7c6cf0" /></a>
</p>

<p align="center">
  <a href="https://lumind.si">lumind.si</a> ·
  <a href="https://www.npmjs.com/package/lumind">npm</a> ·
  <a href="#quickstart">quickstart</a> ·
  <a href="docs/overview.html">overview</a>
</p>

Most agent memory is a black box: it writes junk, contradicts itself, never forgets and leaves no
audit trail. Lumind is the control plane around the store you already have - an append-only ledger
with provenance, policy-gated writes, duplicate and contradiction review, and a context compiler
that packs under a token budget and hands back a manifest for every read.

The ledger is the source of truth. Retrieval, review and retention are projections or decisions on
top of it; nothing destructive happens without an explicit call.

## Quickstart

```bash
pnpm install          # once: tokenizer + embedding deps
pnpm model:fetch      # optional: cache the local MiniLM embedder (~24 MB)
pnpm test             # full suite (122 pass, 1 skipped without a test DB)
pnpm inspector        # memory inspector at http://localhost:3001
pnpm example:support  # a support agent end to end
```

## Install

```bash
pnpm add lumind
```

```ts
import { createLumind } from "lumind";

// Local SQLite (embedded, single-process)
const local = createLumind({ dbPath: "./memory.db" });

// Direct Postgres / pgvector ledger (lazy-connect)
const pg = createLumind({
  postgres: process.env.DATABASE_URL!,
  // optional: tenantId/projectId for hosted-style multi-tenant scoping
});

// Hosted SaaS (Lumind API key from the lumind-web dashboard)
const hosted = createLumind({
  url: process.env.LUMIND_URL!,
  apiKey: process.env.LUMIND_API_KEY!,
});
```

Published on npm as [`lumind`](https://www.npmjs.com/package/lumind). You can also run from source:
`pnpm install`, then `pnpm test` / `pnpm inspector`.

| Package | Status | What it is |
| ------- | ------ | ---------- |
| `lumind` | published on npm | Public package: SDK + core + adapters + the `lumind-mcp` bin |
| `@lumind/core` | workspace-internal | Ledger, policy, scorers, packer, manifest, embeddings, tokenizer |
| `@lumind/adapters` | workspace-internal | Adapter contract + suite, in-memory, SQLite and pgvector adapters |
| `@lumind/mcp` | workspace-internal | MCP server source; shipped inside `lumind` as `lumind-mcp` |
| `@lumind/inspector` | local app | The vanilla memory inspector (`pnpm inspector`) |

## What you get

| Area | What it does |
| ---- | ------------ |
| Ledger | Append-only SQLite events plus rebuildable current-state rows, versions, reviews and retrieval log |
| Context compiler | Quota-first, placement-aware packer with a manifest on every read: tokens, cost, why each item is in or out |
| Memory quality | Exact-hash, MinHash and embedding dedupe; contradiction review with read-time suppression; PII masking |
| Policy | Scopes, TTL, redaction, legal hold and size caps - simulated before applied |
| Interfaces | TypeScript SDK (`get`, `history`, `redact`, `health`, ledger `export`), MCP server over stdio (16 tools, prompts, resources), local web inspector |
| Runtime | Node 24+, SQLite via `node:sqlite`, local ONNX MiniLM embeddings, exact o200k tokenizer |

## Why Lumind

- **Auditable by default.** Every mutation is a ledger event and no code path updates or deletes
  one. Inspect any memory's versions, contradiction edges, reviews and retrievals.
- **Budgeted reads.** The packer fills quota sections first, suppresses facts a newer source
  contradicted and enforces the budget with the exact tokenizer. The manifest explains every
  inclusion and exclusion.
- **Conflicts are reviewed, not guessed.** Dedupe and contradiction checks create review items and
  edges; they never merge or invalidate automatically.
- **Retention you can defend.** Utility plus policy, simulated before it is applied - no default
  decay.

## Evidence

Every design choice traces to an experiment. All experiment data is synthetic; E5 accuracy is
simulated from a disclosed model and E6 is an explicit cost model. Raw numbers are in
[`results/`](results).

| Experiment | Measured | Decision it drove |
| ---------- | -------- | ----------------- |
| E1 retention | utility won 9/9 regime x capacity cells; under a poison flood Ebbinghaus was 83.7% junk vs 3.0% for utility | utility + policy retention, no decay |
| E2 retrieval | BM25 P@5 0.289 vs RRF 0.258 with a weak dense path | hybrid retrieval stays conditional |
| E3 dedupe | best F1 0.776 (MinHash 0.5); embedding@0.8 precision 0.018 | review-only cascade, never auto-merge |
| E4 contradiction | surface rules 0.778 detection at 0.500 false positives | review queue, never auto-invalidate |
| E5 packing | needle inclusion 1.00 vs 0.50 at a 1k budget; middle position 0.511 vs start 0.800 | quota-first packing + placement |
| E6 cost | break-even turn 2-93 (median 15); 24 -> 109 with caching on one config; savings -563.9% to +97% | prompt-cache-aware cost in the manifest |

## Docs and links

- [CHANGELOG.md](CHANGELOG.md) - notable changes per version
- [docs/overview.html](docs/overview.html) - self-contained visual overview (open it in a browser)
- [docs/quickstart.md](docs/quickstart.md) - 5-minute local setup
- [docs/debug-tutorial.md](docs/debug-tutorial.md) - "Why did my agent say this?"
- [docs/troubleshooting.md](docs/troubleshooting.md) - hash fallback, single-writer limits, projection drift
- Website: https://lumind.si
- npm: https://www.npmjs.com/package/lumind
- Inspector: `pnpm inspector` -> http://localhost:3001
- MCP server: [packages/mcp](packages/mcp)

## Advanced retrieval (opt-in)

- **Query decomposition (default on, deterministic):** `pack()` can split compound/list/comparison questions into bounded sub-queries and fuse their ranked hits (RRF) before packing. Disable per call with `decompose: "off"`, or inject a custom `queryDecomposer`.
- **Pluggable local embedders:** set `embedding: "local"` + `embeddingModel` (or `LUMIND_EMBEDDING_MODEL`) to use cached local ONNX models such as `Xenova/bge-small-en-v1.5` / `Xenova/bge-base-en-v1.5`. Query-prefix models apply the prefix only to search queries. Fetch models ahead of time with `pnpm model:fetch -- --model <id>`.
- **Optional reranker:** configure `reranker: "local"` (cached ONNX cross-encoder) or pass a custom reranker callback. Reranking is off by default and fail-closed.
- **Optional fact distillation (write-time):** pass `memoryDistiller` to `createLumind()` to store validated atomic child facts linked to the raw source turn (`derived_from` + `distilled_from` edge). Raw turns remain in the ledger; distillation is opt-in and fail-open.
- **Optional session observer:** pass `sessionObserver` and call `observeSession()` to store one dense, date-grounded observation memory per conversation session (linked via `summarizes_session`). Relative dates are resolved deterministically and copied verbatim — the LLM never does weekday math.

## Hosted (beta)

Hosted Lumind SaaS lives in the **`lumind-web`** repo, not in this repo. This repo contains the local SDK/core/adapters/MCP/inspector; there is no `apps/hosted` here.

Connect to a hosted deployment with the same entry point using an API key from the lumind-web dashboard:

```ts
import { createLumind } from "lumind";

const lm = createLumind({
  url: process.env.LUMIND_URL!,
  apiKey: process.env.LUMIND_API_KEY!, // from lumind-web dashboard
});
```

`createRemoteLumind({ url, apiKey })` is also available when you want the remote client type directly. The local SDK in this repo stays free; hosted charges for governance, shared memory, and usage - not for reads.

## How it works

```
write:  content ──► policy (scope, TTL, PII mask) ──► exact content hash
                     │                                    │ duplicate? return existing (idempotent)
                     ▼                                    ▼
                  MinHash / embedding ──► review item (never auto-merge)
                     │
                     ▼
                  contradiction rules + embedding gate ──► edge + review item (never auto-invalidate)
                     │
                     ▼
                  Ledger (append-only events + current-state rows: SQLite or Postgres) ──► adapter mirror (optional)

read:   ledger rows ──► BM25 + embedding retrieval ──► conditional RRF
                     ──► quota sections (pinned / relevant / recent)
                     ──► contradiction suppression ──► placement (sandwich default)
                     ──► context + manifest (exact tokens, prompt-cache-aware cost, why each item in/out)

retain: utility = recency + quality-gated frequency + importance ──► simulate ──► never automatic decay
```

## Use the SDK

Pick a mode with the same `createLumind()` entry point:

- `createLumind({ dbPath })` - local SQLite ledger (embedded, local-first).
- `createLumind({ postgres })` - direct Postgres/pgvector ledger (lazy-connect; accepts a connection string or `{ connectionString, pool }`).
- `createLumind({ url, apiKey })` - hosted Lumind SaaS client (API key from the lumind-web dashboard).

```ts
import { createLumind } from "lumind"; // from source: "./packages/sdk/src/index.ts"

const lm = createLumind({ dbPath: "./memory.db" }); // local SQLite mode

const { memory } = await lm.remember({
  content: "Customer prefers invoices by email.",
  scope: { userId: "usr_42" },
  source: { kind: "chat", trust: "trusted" },
});

const packed = await lm.pack({
  query: "How should I invoice?",
  scope: { userId: "usr_42" },
  budgetTokens: 400,
  answerStyle: "auto", // "auto" | "strict" | "preference" | "compose" | "inference" (also "factual" | "counting" | "temporal")
});
console.log(packed.context);
console.log(packed.manifest.answerStyle, packed.manifest.answerStylePrompt);
console.log(packed.manifest.composed); // high/medium/low confidence deterministic signals when detected
console.log(packed.manifest.items, packed.manifest.excluded);

await lm.forget(memory.id, { reason: "customer request" });
lm.close();
```

`answerStyle` guides downstream prompting and is echoed on `packed.manifest.answerStyle` / `packed.manifest.answerStylePrompt`:
- `"auto"` (default): infers `factual`, `preference`, `counting`, or `temporal` from query phrasing.
- `"strict"`: strict factual grounding only (say `"unknown"` when absent); `"factual"` is kept as an alias.
- `"preference"`: tailors recommendations directly to the user's stated preferences and history.
- `"compose"`: directs the model to verify `## Computed Signals`, deduplicate items, compare normalized dates chronologically, and compute exact totals step by step.

`## Computed Signals` are emitted in `packed.context` only when deterministic composition has `confidence: "high"`; lower-confidence matches stay inspectable on `packed.manifest.composed` and fall back to raw evidence + LLM.

Embeddings: by default Lumind uses a local ONNX MiniLM model (`Xenova/all-MiniLM-L6-v2`,
384 dimensions) when its files are cached under `data/models`, and the clearly labelled hashed
n-gram fallback otherwise. Nothing is downloaded at runtime; `pnpm model:fetch` is the only step
that uses the network. `LUMIND_EMBEDDING=hash|local|auto` and `LUMIND_TOKENIZER=o200k|estimate`
override the defaults, and `LUMIND_MODEL_CACHE` moves the cache.

## Layout

| Path | What it is |
| ---- | ---------- |
| `apps/inspector/` | Local memory inspector: `node:http` JSON API + one static page with hash-routed screens (`pnpm inspector`) |
| `packages/core/` | Types, SQLite ledger, policy engine, scorers, contradiction check, quota packer, manifest, retention simulation, embedding providers and tokenizer |
| `packages/sdk/` | `createLumind(...)` in 3 modes: local SQLite (`dbPath`), direct Postgres (`postgres`), hosted SaaS (`url` + `apiKey`); surface: `remember`, `recall`, `pack`, `inspect`, `forget`, `review`, `resolveReview`, `simulateRetention`, `reembed`, `embeddingStatus`, `list`, `ledger`, `get`, `history`, `redact`, `health`, `export` |
| `packages/adapters/` | Adapter contract + reusable contract suite, in-memory reference adapter, SQLite adapter, pgvector adapter (`lumind/adapters/pgvector`, `pg` optional peer) |
| `packages/mcp/` | MCP server over stdio exposing 16 memory tools (remember/recall/pack/forget/inspect/review/health/retention/ledger/manifest/audit/projection), plus `memory_pack`/`memory_review` prompts and `lumind://ledger` / `lumind://health` resources |
| `evals/` | Eval harness (`pnpm eval`): fixture smoke suite plus a file-based suite with a full-context baseline, per-question files and a labelled offline answerer stand-in |
| `packages/cli/` | CLI (`node packages/cli/src/cli.ts init|inspect|export|audit`) over the same ledger; `packages/config/` remains a placeholder for later |
| `docs/` | Self-contained visual overview (overview.html), quickstart, debug tutorial, troubleshooting |
| `examples/` | Three runnable agents using the SDK end-to-end |
| `tests/` | `node:test` coverage of the write path, dedupe, contradiction, packer, manifest, forget, retention, adapters, router and the web APIs |
| `experiments/`, `results/` | The six earlier experiments and their raw JSON (unchanged) |

## Examples: what each one demonstrates

### Support agent - customer memory across sessions

```bash
node examples/support-agent/index.ts
```

Proves: persistence across a process restart, PII masking on write, a stale fact contradicted by a
newer one and resolved through review, a forgotten memory disappearing from reads, a budgeted pack
with a manifest, and utility vs FIFO retention. Memory ids vary per run.

```text
=== session 2: recall across the restart ===
  mem_d521b4b00803 score=0.730  Customer prefers invoices by email.

=== contradiction: the customer switched from email to Slack ===
  flagged  mem_d521b4b00803 vs newer mem_b39cc65bfa47  (contradiction, 0.8)  same assertion frame, different value ("invoices slack" vs "invoices email")
  rev_1 [contradiction] supersede  contradiction candidate (0.80, heuristic): same assertion frame, different value ("invoices slack" vs "invoices email")
  resolved rev_1: mem_d521b4b00803 is now [superseded] Customer prefers invoices by email.

=== forget one memory on request ===
  forgotten memory still in active recall: false
  inspect mem_41705fa28fc3 [forgotten] Customer's timezone is Europe/Berlin.

=== retention simulation: utility vs FIFO (capacity 3) ===
  retention simulation (utility) capacity=3 candidates=6 tokensFreed=24
    keep   mem_774a38af0860 utility=1.789  Acme Corp: Enterprise plan.
    keep   mem_196b67021707 utility=0.815  Customer integration uses the legacy v1 API.
    keep   mem_e5e58045883e utility=0.676  Session note: customer also asked about SSO setup.
  retention simulation (fifo) capacity=3 candidates=6 tokensFreed=25
    keep   mem_774a38af0860 utility=1.789  Acme Corp: Enterprise plan.
    keep   mem_3ee6cf6b5dc8 utility=0.657  Customer contact email is [redacted:email].
    keep   mem_196b67021707 utility=0.815  Customer integration uses the legacy v1 API.
    forget mem_e5e58045883e utility=0.676  Session note: customer also asked about SSO setup.  (older than the capacity cut (FIFO))
```

### Coding agent - procedural memory

```bash
node examples/coding-agent/index.ts
```

Proves: an error episode, its fix and a verification are stored in one session; a distilled
procedure is recalled when the same error reappears in a new suite; the pack stays inside the token
budget and the procedure is included.

```text
=== session 2: same error reappears in another suite ===
  mem_29acc2ad6ebc [procedural] score=0.954  Procedure: on Cannot find module '<pkg>', run pnpm add <pkg> and rerun the test.

=== pack the procedure into context under a budget ===
  manifest req_a49ba02a3b  budget=120  used=107  manifestVersion=1
    tokens exact by gpt-tokenizer/o200k_base
    embedding local-onnx:Xenova/all-MiniLM-L6-v2 (384d)
    section relevant  budget=  84 used=  77
    in  mem_29acc2ad6ebc [relevant] pos=5 score=0.954 26tok - relevant: rank 4 score=0.953 (bm25 1.76, vector 0.3)

=== apply the procedure and record the outcome ===
  procedure mem_29acc2ad6ebc useCount=2 quality=1
  retrieval req_a49ba02a3b included=true section=relevant reason=relevant: rank 4 score=0.953 (bm25 1.76, vector 0.3)
```

### Research agent - findings, sources, dedupe and contradiction suppression

```bash
node examples/research-agent/index.ts
```

Proves: findings carry sources; a reordered near-duplicate is flagged for review but not merged; a
newer source flags an older one, and the packer suppresses the older one in context while both stay
active in the ledger.

```text
=== review queue (nothing is auto-merged or auto-deleted) ===
  rev_4 [contradiction] open proposed=supersede  update candidate (0.56, heuristic): same topic with different numbers (2026/10/0.88 vs 2024/10/0.95)
  rev_1 [duplicate] open proposed=forget  possible duplicate (embedding 0.98): local-onnx:Xenova/all-MiniLM-L6-v2 cosine 0.979 >= 0.95

=== both conflicting findings are still active in the ledger ===
  mem_c4b8aac1c266 status=active edges=contradicts->mem_1c56e3346308
  mem_1c56e3346308 status=active edges=contradicts->mem_c4b8aac1c266, contradicts->mem_4266c41c424f, contradicts->mem_c74580479f46

=== pack: contradiction suppression in the manifest ===
  out mem_c4b8aac1c266 [contradiction] - suppressed by newer mem_1c56e3346308: update: same topic with different numbers (2026/10/0.88 vs 2024/10/0.95)

=== recall still sees both (raw ranking has no suppression) ===
  mem_c74580479f46 score=1.000  Paper A (2024): HNSW recall@10 is 0.95 on the 1M-vector benchmark.
  mem_c4b8aac1c266 score=0.985  Benchmark X (2024): HNSW recall@10 is 0.95 after tuning.
```

## MCP server

Minimal MCP (JSON-RPC 2.0 over stdio), no MCP SDK required:

```bash
npx lumind-mcp --db ./memory.db     # from the npm package
LUMIND_DB_PATH=./memory.db node packages/mcp/src/server.ts   # from source
```

Client configuration (generic JSON config):

```json
{
  "mcpServers": {
    "lumind": {
      "command": "node",
      "args": ["packages/mcp/src/server.ts"],
      "env": { "LUMIND_DB_PATH": "./memory.db" }
    }
  }
}
```

Claude Desktop / Cursor (npx, from the npm package):

```json
{
  "mcpServers": {
    "lumind": {
      "command": "npx",
      "args": ["-y", "lumind-mcp", "--db", "./memory.db"]
    }
  }
}
```

The MCP server has no auth unless `LUMIND_MCP_API_KEY` is set; then every request must
carry `"auth":"<token>"` in its params (or top-level). Threat model: it only
reads/writes the local ledger DB you point it at, and it is meant for
single-user local use.

Tools: `memory_remember`, `memory_recall`, `memory_pack`, `memory_forget`, `memory_inspect`,
`memory_review_list`, `memory_review_resolve`, `memory_health`, `memory_simulate_retention`,
`memory_ledger`. Prompts: `memory_pack`, `memory_review`. Resources: `lumind://ledger`,
`lumind://health`.
`tests/mcp.test.ts` drives the real server over stdio. The server logs the active embedding and
tokenizer on stderr; `LUMIND_EMBEDDING`, `LUMIND_TOKENIZER` and `LUMIND_MODEL_CACHE` configure them
(see above).

## Web inspector

A local, dependency-free inspector over the same SDK and SQLite ledger. No framework, no build
step, no auth - it binds localhost and is meant for watching the MVP work. Hash routing keeps it
one static page with six screens.

```bash
pnpm inspector      # http://localhost:3001
```

First run creates `apps/inspector/.data/demo.db` and seeds 12 memories across three scopes.
Environment knobs: `PORT` (default `3001`), `LUMIND_WEB_DB` (database path).

### Page map

| Route | Page | What it shows |
| ----- | ---- | ------------- |
| `#/overview` | Overview | Summary only: memory, open-review and agent totals; counts per scope; the latest open review items; the last ledger events. No tables of everything. |
| `#/agents` | Agents | Agent tabs (support / coding / research), the selected agent's description and scope, its memories, and a Run button that opens the run view. |
| `#/run/:agent` | Run | A separate screen: status badge, numbered step log, Run again, back link. Page nav and the agent switcher are hidden while running. An unknown agent shows a not-found state listing the available agents. |
| `#/memories` | Memories | The memory table with search, status filter, a scope/agent dropdown and the detail drawer (provenance, contradiction history, retrieval count, forget). |
| `#/pack` | Pack | Query + budget + scope; compiled context and the manifest with included/excluded reasons, tokens and cost. |
| `#/ledger` | Ledger | The append-only event stream, newest first, with a refresh action. |

Each page fetches only its own data. The agent switcher lives in the header, is persisted to
`localStorage` (`lumind.agent`) and is shared by every page: it picks the agent on Agents, the
default scope on Memories and Pack, and is set by the Run route. The Memories scope dropdown can
still override it for the session.

### JSON API

| Method | Route | Purpose |
| ------ | ----- | ------- |
| GET | `/api/agents` | Agent catalogue plus live counts per agent and per scope, and totals |
| GET | `/api/reviews?status=&limit=` | Open (or resolved) review items |
| GET | `/api/memories?q=&status=&scope=` | List memories with derived validity and open review counts |
| GET | `/api/memories/:id` | Provenance, versions, edges, reviews, retrievals, retrieval count, ledger |
| POST | `/api/memories` | Write `{ content, kind?, scope?, source?, importance?, metadata? }` |
| POST | `/api/memories/:id/forget` | Forget `{ reason, mode?: "soft" \| "hard" }`; `DELETE /api/memories/:id` also works |
| POST | `/api/pack` | Pack `{ query, budgetTokens, scope?, placement?, suppressContradictions? }` |
| POST | `/api/scenarios/:name` | Run `support`, `coding` or `research` |
| GET | `/api/ledger?limit=` | Append-only ledger events in order |

## What is real vs simulated

| Piece | Status |
| ----- | ------ |
| Ledger (append-only events, versions, reviews, retrieval log) | **Real** (SQLite file-backed via `node:sqlite`; Postgres-backed ledger for `postgres` mode) |
| Scope isolation, TTL expiry, legal hold, PII masking | **Real** (regex PII, policy-driven) |
| Exact-hash dedupe | **Real** |
| MinHash near-duplicate score | **Real algorithm** over token 3-shingles |
| Embedding cosine | **Real local model** when cached: ONNX `all-MiniLM-L6-v2` (384d, offline via `@huggingface/transformers`). The hashed n-gram embedding is an explicit, labelled fallback; an API provider is opt-in |
| Embedding storage and re-embedding | **Real**: vectors are keyed by model id in SQLite; `reembed()` migrates after a model change and records it in the ledger |
| Contradiction detection | **Heuristic**: surface rules + embedding gate, clearly labelled; not an LLM judge |
| BM25, RRF, quota packing, placement, manifest | **Real implementations** with documented heuristics |
| Token counts | **Real tokenizer** (`gpt-tokenizer`, o200k BPE) recorded in the manifest; the ~4 chars/token estimate is an explicit fallback only |
| Cost in the manifest | **Explicit cost model** ($3/M in, $0.30/M cached, $15/M out), not a measured bill |
| Retention utility + simulation | **Real** ranking/simulation; the weights are disclosed heuristics |
| Retention enforcement | **Real**: `enforceRetention()` defaults to dry-run (writes nothing); a real run forgets via `forget()` semantics, refuses wholesale on legal hold (`policy_denied`), and appends one `retention.enforced` ledger event |
| MCP transport and tools | **Real** minimal protocol subset over stdio |
| Web inspector | **Real** `node:http` server + vanilla UI rendering actual SDK responses; no mocked data |
| pgvector adapter | **Real** optional projection (`lumind/adapters/pgvector`, `pg` peer dep): SQL scope/kind filters, HNSW cosine index; contract suite runs when `LUMIND_TEST_PGVECTOR_URL` is set (see `docker-compose.pgvector.yml`), skipped otherwise |
| Mem0 adapters | **Not in this MVP** |
| Hosted SaaS control plane / dashboard | **Lives in `lumind-web`** (not in this repo); connect from this SDK with `createLumind({ url, apiKey })` |

## Tests

```bash
pnpm test        # node --test "tests/**/*.test.ts"
```

Measured result on Node 26.5.0:

```text
ℹ tests 70
ℹ suites 0
ℹ pass 69
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 5398.0012
```

Coverage: write path and scope isolation, exact and near dedupe, contradiction review and
suppression, packer budget/quota/placement, manifest token and cost arithmetic, exact tokenizer
counts, embedding provider dimensions and re-embedding on model change, soft/hard forget and
legal hold, retention utility vs FIFO and the poison guard, the MCP round trip, the web API
handlers (list, pack, detail, forget, ledger, `/api/agents`, `/api/reviews`, error mapping,
scenario), the hash router, and the adapter contract.

Tests run with `LUMIND_EMBEDDING=hash` (`tests/test.env`) for determinism and speed; the real
local ONNX provider is exercised explicitly in `tests/embeddings-tokenizer.test.ts` when its model
is cached.

## Limitations

- The default embedder is a small general-purpose model (MiniLM-L6, 384d). It is not tuned for any
  domain and can still miss paraphrases; dedupe stays review-only. If `data/models` is absent, the
  labelled hash fallback is used (`provider: "hash"`, `fallback: true`). The active embedder and fallback
  warning are visible in `health().embedding` / `health().warnings` and in every pack manifest `embedding`
  field. Run `pnpm model:fetch` to get the real local model. The API embedding provider is a thin
  OpenAI-compatible client, not a tested vendor integration.
- Contradiction rules over-flag: the research example produces several identical "update" reviews
  for distinct papers, and a negation-polarity mismatch can suppress an unrelated memory in the
  pack. E4 measured 0.778 detection at 0.500 false positives for surface rules. Treat
  the queue as triage, not truth.
- Token counts are exact for the default o200k tokenizer. A different downstream model has a
  different tokenizer, so the manifest records which one counted; the estimate fallback is
  labelled and only used when explicitly selected.
- Cost is a model. Prompt-cache hit rate is an assumption (default 90%), and E6 showed the
  economics can invert per configuration.
- `hybrid: "auto"` uses a score floor to decide between BM25, vector and RRF - a heuristic, not a
  per-corpus quality evaluation.
- In SQLite mode (`dbPath`), the ledger is single-process (`busy_timeout` set; one writer). Scope
  filters push down to SQL on normalized columns with per-scope indexes, but ranking still scans
  the active set in JS (no ANN index in the ledger): `pnpm bench` measures warm pack medians of
  ~0.2s at 1k memories, ~1.1s at 10k, and ~13s at 100k on this machine (hash embedder, synthetic
  contents). Writes compare at most `limits.peerCandidates` same-scope peers (default 200; a hit is
  reported on the result and in the ledger, never silent). Direct Postgres mode (`postgres`) uses a
  Postgres-backed ledger (lazy-connect); the pgvector adapter pushes search-side scope/kind filters
  and cosine ANN into SQL. Adapters search with an injected embedder when one is supplied,
  otherwise the labelled hashed n-gram stand-in.
- The MCP server implements only the protocol subset it needs (initialize, ping, tools, prompts,
  resources) and has no auth; it is a local stdio server.
- The contradiction judge is opt-in and injected by the caller (`contradictionJudge` in
  `createLumind`, per-write `contradiction: "judge"`); Lumind ships no model call for it. It only
  ever clears or confirms a rules-flagged candidate for review - precision against a real model
  has not been measured yet, so the rules default is unchanged.
- Ledger schema migrations are versioned (`PRAGMA user_version`): opening a 0.1.0 database stamps
  v1 then v2 (normalized scope columns + indexes), records one `schema.migrated` event per applied
  migration, and leaves a `*.pre-v0-schema-v2.bak` copy beside it.
- The web inspector is a local single-user tool: no auth, no multi-tenant isolation beyond scopes,
  no review-resolution buttons outside the scenarios, and its demo SQLite file persists between
  runs (delete `apps/inspector/.data/demo.db` to reseed). Routing is client-side hash routing on one
  static page (no SSR).
- The embedding is a neural model now, but nothing else is: contradiction detection, quality
  scoring and retention weights remain disclosed heuristics. The API embedder is the only path
  that touches the network, and only when explicitly selected.

## Experiments (previous work in this package)

| Path | What it is |
| ---- | ---------- |
| `experiments/` | Six dependency-light TypeScript experiments testing the memory research findings |
| `results/` | Per-experiment JSON with numbers, edge cases and a one-line verdict |

```bash
node experiments/run-all.ts     # all six
node experiments/e1-retention.ts
```

All experiment data is synthetic; embeddings and the E5 reader are disclosed stand-ins, and E6 is an
explicit cost model. See `experiments/README.md`.

## License and open core

[Apache-2.0](LICENSE). The SDK, core, adapters, MCP server and CLI are open source under it. The
hosted control plane and hosted web app live elsewhere and are proprietary. There are no paid tiers
today: the local product is free, and team features may come later.
