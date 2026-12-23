# Contributing

Thanks for looking. Lumind is a local-first TypeScript memory layer; small, well-tested changes are
the easiest to review.

## Setup

```bash
pnpm install
pnpm test          # node:test, no build step
pnpm inspector     # optional: the memory inspector on http://localhost:3001
```

Node 24+ is required (the code runs as TypeScript directly). `pnpm model:fetch` caches the local
ONNX embedder; tests use the labelled hash embedding via `tests/test.env` for determinism.

## What to work on

- [GAPS-PLAN.md](GAPS-PLAN.md) lists known gaps and their priorities.
- Bug reports and small fixes are always welcome.
- For a larger feature, open an issue first so we can agree on the shape.

## Expectations

- Add or update a `node:test` test for every behavior change. `pnpm test` must pass.
- Keep dependencies minimal; prefer Node builtins.
- Match the surrounding style: ESM, `.ts` extensions in imports, explicit types, no enums or
  parameter properties (Node strips types without transforming).
- Never commit secrets, `.env` files, database files or generated output.
- Use conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

## Pull requests

Describe what changed and why, link the issue if there is one, and paste the test result. PRs
that change memory semantics (what is stored, when it is suppressed or deleted) need a short note
in the PR body explaining the user-visible effect.

## Releasing

The public package is `lumind` in `packages/sdk`: one package with the SDK, core, adapters and the
`lumind-mcp` bin.

Manual release (needs an npm account that owns the unscoped `lumind` name - no scope/org needed):

```bash
npm login
pnpm test
pnpm build
pnpm --filter ./packages/sdk publish --access public
```

Tag-driven release: pushing a `v*` tag runs `.github/workflows/release.yml` (tests, build, then
`npm publish --provenance --access public` in the `release` environment with `NPM_TOKEN`).
Bump `packages/sdk/package.json` before tagging.

