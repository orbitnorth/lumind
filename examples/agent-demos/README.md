# Lumind Agent Demos (3 projects)

Three small agent examples that use **Lumind memory** in two modes:
- **Local**: `createLumind({ dbPath })` (SQLite on disk)
- **Hosted**: `createLumind({ url, apiKey })` (Lumind hosted SaaS)

All agents use a free LLM provider (Pollinations text API, no key required) for simple tool-choice/reply generation. The agent tools and memory logic are real.

## Projects
- `support-agent/` - support agent with order/refund/ticket tools; remembers customer preferences.
- `coding-agent/` - coding agent with repo/conventions/check tools; remembers engineering decisions.
- `research-agent/` - research agent with note search/source tools; remembers findings.

## Setup
```bash
npm install
```

## Run (local memory)
```bash
cd support-agent && node run-local.mjs
cd ../coding-agent && node run-local.mjs
cd ../research-agent && node run-local.mjs
```

## Run (hosted Lumind)
Set your hosted key (or place it in `../.demo-key` for local demo setup):
```bash
# PowerShell
$env:LUMIND_URL="https://lumind.si"
$env:LUMIND_API_KEY="lm_live_..."
cd support-agent && node run-hosted.mjs
```

## What to verify
- Agent executes real tools.
- Agent stores memories (`MEMORY SAVED:` lines).
- Final summary shows recalled memories from Lumind.
- Hosted mode uses the same Lumind API via `url + apiKey`.
