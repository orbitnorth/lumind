# Incident Ops Agent (Lumind memory demo)

A bigger multi-file agent example: an incident operations agent that investigates service issues, checks deploys/runbooks/customer impact, opens incidents, and posts updates.

## Why Lumind matters here

This agent gets real value from memory across sessions:

- remembers service owners and channels
- remembers runbook causes and mitigation steps
- remembers incident IDs and what was already communicated
- remembers customer impact and prior findings
- recalls that context on the next turn/session so it does not start from zero

Without memory, every incident follow-up loses context. With Lumind, the agent can pack the right service-scoped facts before answering.

## Files

- `run-local.mjs` / `run-hosted.mjs` - entry points
- `src/agent.mjs` - agent loop (recall -> tools -> answer -> remember)
- `src/tools.mjs` - tool definitions and execution
- `src/data.mjs` - deterministic service/deploy/runbook/incident data
- `src/memory.mjs` - Lumind scoped memory helpers
- `src/prompt.mjs` - system/extraction prompts

## Run

From `examples/agent-demos`:

```bash
npm install
npm run incident:local
```

Hosted mode:

```bash
# PowerShell
$env:LUMIND_URL="https://lumind.si"
$env:LUMIND_API_KEY="lm_live_..."
npm run incident:hosted
```

## What to look for

Session 1 investigates an API 500 spike, uses tools, opens an incident, and stores durable memories.
Session 2 asks for a follow-up. The agent recalls the previous incident context from Lumind (cause, owner, impact, incident ID) before answering.
