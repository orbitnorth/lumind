# Lumind Agent Demos

Agent examples that use **Lumind memory** in two modes:
- **Local**: `createLumind({ dbPath })` (SQLite on disk)
- **Hosted**: `createLumind({ url, apiKey })` (Lumind hosted SaaS)

All demos use a free LLM provider (Pollinations text API, no key required) for simple tool-choice/reply generation. The agent tools and memory logic are real.

## Projects
- `support-agent/` - support agent with order/refund/ticket tools; remembers customer preferences.
- `coding-agent/` - coding agent with repo/conventions/check tools; remembers engineering decisions.
- `research-agent/` - research agent with note search/source tools; remembers findings.
- `incident-ops-agent/` - bigger multi-file incident ops agent; investigates outages with tools and carries incident context across sessions with Lumind memory.

## Setup
```bash
npm install
```

## Run (local memory)
```bash
npm run support:local
npm run coding:local
npm run research:local
npm run incident:local
```

## Run (hosted Lumind)
```bash
# PowerShell
$env:LUMIND_URL="https://lumind.si"
$env:LUMIND_API_KEY="lm_live_..."
npm run support:hosted
npm run coding:hosted
npm run research:hosted
npm run incident:hosted
```

## What to verify
- Agent executes real tools.
- Agent stores memories after turns.
- Follow-up turns/sessions recall relevant memories from Lumind.
- Hosted mode uses the same Lumind SDK interface with `url + apiKey`.
