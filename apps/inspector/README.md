# @lumind/inspector

The local memory inspector: a dependency-free `node:http` server plus one static page with
hash-routed screens (Overview, Agents, Run, Memories, Pack, Ledger) over the Lumind SDK.

```bash
# from saas/lumind
pnpm inspector          # http://localhost:3001
# or directly
node apps/inspector/server.ts
```

Environment: `PORT` (default 3001), `LUMIND_WEB_DB` (default `apps/inspector/.data/demo.db`).
The demo database is created and seeded on first run; delete it to reseed.

API routes are documented in the root [README](../../README.md#web-interface-memory-inspector).
Tests for the API handlers and router live in [`tests/`](../../tests).
