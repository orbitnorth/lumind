# @lumind/cli

CLI for Lumind: `init`, `inspect <id|query>`, `export`, `audit`.

Run with Node 24+ (type stripping):

```bash
node packages/cli/src/cli.ts init --db ./memory.db
node packages/cli/src/cli.ts inspect <id|query> --db ./memory.db
node packages/cli/src/cli.ts export --db ./memory.db --out ./export
node packages/cli/src/cli.ts audit --db ./memory.db
```

Commands:
- `init` - create/open the ledger DB and print next steps.
- `inspect <id|query>` - by memory id, print the full inspect report (memory, versions, edges, retrievals, reviews, ledger); otherwise treat the argument as a query and print recall hits.
- `export` - write `audit-bundle.json`, `ledger.jsonl` and `memories.json` into `--out` (default `./lumind-export`).
- `audit` - print health, open reviews, and projection status (projection status requires an adapter; without one it reports an error note).

The CLI uses the same local ledger as the SDK/MCP server; no network calls.
