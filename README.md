# Lumind

The memory control plane for AI agents: **inspectable, budgeted, trustworthy**.

This package holds the Lumind MVP plus the research that shaped it. The MVP is a local-first
TypeScript implementation of the pieces the evidence supports: an append-only ledger, a policy
engine, duplicate/contradiction scorers, a quota-first context compiler with a manifest,
utility-based retention with simulation, and a small web inspector for watching it work.

The SDK, inspector and tests run on Node 24+ (tested on Node 26) straight from TypeScript, with
`node:sqlite` from the standard library. `pnpm install` is needed once for the tokenizer and
embedding dependencies (and the Next.js marketing site). The product itself is local - no network
calls at runtime, no paid APIs, no cloud; the only network step is the one-time
`pnpm model:fetch` that caches the embedding model.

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
                  SQLite ledger (append-only events + current-state rows) ──► adapter mirror (optional)

read:   ledger rows ──► BM25 + embedding retrieval ──► conditional RRF
                     ──► quota sections (pinned / relevant / recent)
                     ──► contradiction suppression ──► placement (sandwich default)
                     ──► context + manifest (exact tokens, prompt-cache-aware cost, why each item in/out)

retain: utility = recency + quality-gated frequency + importance ──► simulate ──► never automatic decay
```

The ledger is the source of truth. Retrieval, review and retention are projections or decisions on
top of it; nothing destructive happens without an explicit call.

## Quickstart

```bash
# from saas/lumind
pnpm model:fetch             # once: cache the local MiniLM embedder (~24 MB, then offline)
pnpm test                    # 42 tests, node:test
pnpm inspector               # inspector at http://localhost:3001
pnpm example:support         # or: node examples/support-agent/index.ts
pnpm example:coding
pnpm example:research

pnpm install                 # once, for the Next.js marketing site
pnpm web                     # marketing site at http://localhost:3002
pnpm web:build               # production build of the site
```

Embeddings: by default Lumind uses a local ONNX MiniLM model (`Xenova/all-MiniLM-L6-v2`,
384 dimensions) when its files are cached under `data/models`, and the clearly labelled hashed
n-gram fallback otherwise. Nothing is downloaded at runtime; `pnpm model:fetch` is the only step
that uses the network. `LUMIND_EMBEDDING=hash|local|auto` and `LUMIND_TOKENIZER=o200k|estimate`
override the defaults, and `LUMIND_MODEL_CACHE` moves the cache.

```ts
import { createLumind } from "./packages/sdk/src/index.ts";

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

## Layout

| Path | What it is |
| ---- | ---------- |
| `apps/web/` | Next.js 16 marketing site plus the docs section (`/docs`): shadcn/ui, Tailwind, App Router (`pnpm web`) |
| `apps/inspector/` | Local memory inspector: `node:http` JSON API + one static page with hash-routed screens (`pnpm inspector`) |
| `packages/core/` | Types, SQLite ledger, policy engine, scorers, contradiction check, quota packer, manifest, retention simulation, embedding providers and tokenizer |
| `packages/sdk/` | `createLumind({ dbPath, adapter?, clock?, policy?, cost?, embedding?, tokenizer? })` with `remember`, `recall`, `pack`, `inspect`, `forget`, `review`, `resolveReview`, `simulateRetention`, `reembed`, `embeddingStatus`, `list`, `ledger` |
| `packages/adapters/` | Adapter contract, in-memory reference adapter, SQLite adapter |
| `packages/mcp/` | MCP server over stdio exposing `memory_remember`, `memory_recall`, `memory_pack`, `memory_forget`, `memory_inspect` |
| `packages/cli/`, `packages/config/` | Placeholders (README only) for later |
| `docs/overview.html` | Self-contained visual overview of Lumind (inline CSS/SVG, opens by double-click) |
| `examples/` | Three runnable agents using the SDK end-to-end |
| `tests/` | `node:test` coverage of the write path, dedupe, contradiction, packer, manifest, forget, retention, adapters, router and the web APIs |
| `experiments/`, `results/` | The six earlier experiments and their raw JSON (unchanged) |
| `MONOREPO.md` | The agreed monorepo layout, dependency direction and migration notes |
| `FINDINGS.md`, `SAAS-PLAN.md`, `SDK-PLAN.md`, `ARCHITECTURE.md` | Research findings and the product/SDK/architecture plans |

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
    in  mem_29acc2ad6ebc [relevant] pos=5 score=0.954 26tok - relevant: rank 4 score 0.953 (bm25 1.76, vector 0.3)

=== apply the procedure and record the outcome ===
  procedure mem_29acc2ad6ebc useCount=2 quality=1
  retrieval req_a49ba02a3b included=true section=relevant reason=relevant: rank 4 score 0.953 (bm25 1.76, vector 0.3)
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
LUMIND_DB_PATH=./memory.db node packages/mcp/src/server.ts
```

Client configuration:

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

Tools: `memory_remember`, `memory_recall`, `memory_pack`, `memory_forget`, `memory_inspect`.
`tests/mcp.test.ts` drives the real server over stdio. The server logs the active embedding and
tokenizer on stderr; `LUMIND_EMBEDDING`, `LUMIND_TOKENIZER` and `LUMIND_MODEL_CACHE` configure them
(see the quickstart).

## Marketing site and docs (apps/web)

Next.js 16 marketing site plus the Lumind documentation. The landing page lives in
`src/app/(marketing)/` with its own layout; the docs live in `src/app/docs/` behind a docs shell
(`src/components/docs/`, nav in `src/lib/docs-nav.ts`). No auth, no dashboard, no billing.

Docs pages: Overview, Quickstart, SDK reference, Architecture, Adapters & self-hosting, MCP
server, Inspector, FAQ - at http://localhost:3002/docs

```bash
pnpm install    # once
pnpm web        # http://localhost:3002
pnpm web:build  # production build
```

The site is light and mem0-inspired, responsive, reduced-motion aware and uses system font stacks (no
remote fonts). `/docs/overview.html` still serves the monorepo document at `docs/overview.html`.

## Web interface (memory inspector)

A local, dependency-free inspector over the same SDK and SQLite ledger. No framework, no build
step, no auth - it binds localhost and is meant for watching the MVP work. Hash routing keeps it
one static page with six screens.

```bash
pnpm inspector      # http://localhost:3001
```

First run creates `apps/inspector/.data/demo.db` and seeds 12 memories across three scopes. Environment
knobs: `PORT` (default `3001`), `LUMIND_WEB_DB` (database path).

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

### Real smoke test responses

Captured from a live server on Node 26 with PowerShell (`Invoke-WebRequest` / `Invoke-RestMethod`) and
`curl.exe`. Hash routes are client-side, so every `/#/...` request returns the same shell. The
scenario log is trimmed to step titles here; the UI renders each step's full detail.

```text
GET /, /#/overview, /#/agents, /#/run/support, /#/memories, /#/pack, /#/ledger
                 -> 200 text/html; charset=utf-8     1582 bytes  (hash routes are client-side; same shell)
GET /styles.css  -> 200 text/css; charset=utf-8     20531 bytes
GET /app.js      -> 200 text/javascript; charset=utf-8 29595 bytes
GET /router.js   -> 200 text/javascript; charset=utf-8  1900 bytes

GET /api/agents
totals: memories=12 openReviews=2 agents=3
support:  total=4 active=4 flagged=0 reviews=0 scope=orgId=acme;userId=usr_42
coding:   total=4 active=4 flagged=0 reviews=0 scope=agentId=coder
research: total=4 active=1 flagged=3 reviews=2 scope=agentId=researcher;namespace=rag-benchmarks
scopes: agentId=coder (4) | agentId=researcher;namespace=rag-benchmarks (4) | orgId=acme;userId=usr_42 (4)

GET /api/reviews?status=open&limit=6
count=2
rev_2 [contradiction] mem_19ab95bc2869 :: update candidate (0.56, heuristic): same topic with different numbers (2026/10/0.88 vs 2024/10/0.95)
rev_1 [contradiction] mem_6bc7dd434bf6 :: update candidate (0.56, heuristic): same topic with different numbers (2026/10/0.88 vs 2024/10/0.95)

GET /api/memories?scope=userId=usr_42,orgId=acme
count=4
mem_c9349109e489 [active] Customer's timezone is Europe/Berlin.
mem_281069cf8d4a [active] Customer contact email is [redacted:email].
mem_cb5fe3c9c494 [active] Customer prefers invoices by email.
mem_101c5e92577a [active] Acme Corp: Enterprise plan.

GET /api/memories/mem_c9349109e489
validity=active versions=1 edges=0 reviews=0 retrievalCount=0 ledger=1

POST /api/memories
id=mem_642e99e4ba03 status=active

POST /api/pack  {"query":"HNSW recall@10 benchmark","budgetTokens":1000,"scope":{"agentId":"researcher","namespace":"rag-benchmarks"}}
tokens=43/1000 method=rrf included=2 excluded=2 cost=0.007629
  [relevant] Benchmark X follow-up (2026): HNSW recall@10 drops to 0.88 once the leaked queries are removed.
  [relevant] Paper A: median p95 latency is 120 ms at 1M vectors.
  excluded: mem_19ab95bc2869 [contradiction] suppressed by newer mem_336c584e4137: update: same topic
            with different numbers (2026/10/0.88 vs 2024/10/0.95)

POST /api/scenarios/support
steps=6 packTokens=47
[info] Recall before replying
[info] Baseline preference
[warn] Contradiction flagged (heuristic)
[ok] Review resolved
[ok] Forget on request
[ok] Pack under budget

GET /api/ledger?limit=8
#1 memory.remembered mem_101c5e92577a
#2 memory.remembered mem_cb5fe3c9c494
#3 memory.remembered mem_281069cf8d4a
#4 memory.remembered mem_c9349109e489
#5 memory.remembered mem_b36c4525c59b
#6 memory.remembered mem_0848d21d7260
#7 memory.remembered mem_b1ae4db2a5ff
#8 memory.remembered mem_0b3da00d06b9

POST /api/memories/mem_642e99e4ba03/forget  {"reason":"page smoke test","mode":"soft"}
ok=true status=forgotten

GET /api/nope
HTTP 404
{"error":{"code":"not_found","message":"no route GET /api/nope"}}
```

Ids and timestamps differ per run; the shapes and numbers above are from one real run.

## What is real vs simulated

| Piece | Status |
| ----- | ------ |
| SQLite ledger, append-only events, versions, reviews, retrieval log | **Real** (`node:sqlite`, file-backed) |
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
| MCP transport and tools | **Real** minimal protocol subset over stdio |
| Web inspector | **Real** `node:http` server + vanilla UI rendering actual SDK responses; no mocked data |
| pgvector/Mem0 adapters, hosted API, dashboard, eval harness | **Not in this MVP** (adapter contract + in-memory reference adapter only) |

## Tests

```bash
pnpm test        # node --test "tests/**/*.test.ts"
```

Measured result on Node 26.5.0:

```text
ℹ tests 42
ℹ suites 0
ℹ pass 42
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

Coverage: write path and scope isolation, exact and near dedupe, contradiction review and
suppression, packer budget/quota/placement, manifest token and cost arithmetic, exact tokenizer
counts, embedding provider dimensions and re-embedding on model change, soft/hard forget and
legal hold, retention utility vs FIFO and the poison guard, the MCP round trip, the web API
handlers (list, pack, detail, forget, ledger, `/api/agents`, `/api/reviews`, error mapping,
scenario), and the hash router (run-route params, normalization, fallback, dispatch regression).

Tests run with `LUMIND_EMBEDDING=hash` (`tests/test.env`) for determinism and speed; the real
local ONNX provider is exercised explicitly in `tests/embeddings-tokenizer.test.ts` when its model
is cached.

## Limitations

- The default embedder is a small general-purpose model (MiniLM-L6, 384d). It is not tuned for any
  domain and can still miss paraphrases; dedupe stays review-only. If `data/models` is absent, the
  labelled hash fallback is used - run `pnpm model:fetch` to get the real model. The API embedding
  provider is a thin OpenAI-compatible client, not a tested vendor integration.
- Contradiction rules over-flag: the research example produces several identical "update" reviews
  for distinct papers, and a negation-polarity mismatch can suppress an unrelated memory in the
  pack. FINDINGS.md E4 measured 0.778 detection at 0.500 false positives for surface rules. Treat
  the queue as triage, not truth.
- Token counts are exact for the default o200k tokenizer. A different downstream model has a
  different tokenizer, so the manifest records which one counted; the estimate fallback is
  labelled and only used when explicitly selected.
- Cost is a model. Prompt-cache hit rate is an assumption (default 90%), and E6 showed the
  economics can invert per configuration.
- `hybrid: "auto"` uses a score floor to decide between BM25, vector and RRF - a heuristic, not a
  per-corpus quality evaluation.
- SQLite is single-process and scope filters run in JS; the adapter contract is the seam where a
  pgvector/Mem0 adapter would push filters down. The adapters still use the hashed n-gram
  embedding for their own search.
- The MCP server implements only the protocol subset it needs (initialize, ping, tools) and has no
  auth; it is a local stdio server.
- The web inspector is a local single-user tool: no auth, no multi-tenant isolation beyond scopes,
  no review-resolution buttons outside the scenarios, and its demo SQLite file persists between
  runs (delete `apps/inspector/.data/demo.db` to reseed). Routing is client-side hash routing on one
  static page (no SSR, no browser automation in this environment).
- The embedding is a neural model now, but nothing else is: contradiction detection, quality
  scoring and retention weights remain disclosed heuristics. The API embedder is the only path
  that touches the network, and only when explicitly selected.

## Experiments (previous work in this package)

| Path | What it is |
| ---- | ---------- |
| `experiments/` | Six dependency-light TypeScript experiments testing the memory research findings |
| `results/` | Per-experiment JSON with numbers, edge cases and a one-line verdict |
| `FINDINGS.md` | What the experiments confirmed, contradicted or could not test |

```bash
node experiments/run-all.ts     # all six
node experiments/e1-retention.ts
```

All experiment data is synthetic; embeddings and the E5 reader are disclosed stand-ins, and E6 is an
explicit cost model. See `experiments/README.md`.
