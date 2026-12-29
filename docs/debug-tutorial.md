# Debug tutorial: "Why did my agent say this?"

Use this workflow when an agent's answer looks wrong, missing, or stale.
Lumind keeps the ledger as the source of truth, so every claim can be traced.

## Scenario: the agent contradicts a stored fact

1. Remember two conflicting facts:

```ts
import { createLumind } from "./packages/sdk/src/index.ts";
const lm = createLumind({ dbPath: "./memory.db" });

await lm.remember({ content: "The API timeout is 30 seconds.", scope: { userId: "u1" } });
await lm.remember({ content: "The API timeout is 5 seconds.", scope: { userId: "u1" } });
```

2. Contradiction rules flag the conflict as an **open review** (they never
   auto-merge or invalidate; that is review-only by design).

3. Inspect the review and the memory:

```bash
node packages/cli/src/cli.ts inspect <memory-id> --db ./memory.db
```

or via the SDK:

```ts
const info = await lm.inspect((await lm.list())[0].id);
console.log(info.reviews); // open review items
```

4. Resolve the review with `resolveReview`. Actions: `keep` (both stay),
   `forget` (one memory is forgotten), `supersede` (the reviewed one is
   superseded by the newer), `redact` (PII redacted).

```ts
const review = (await lm.review({ status: "open" }))[0];
await lm.resolveReview(review.id, "forget", { reason: "customer clarified" });
```

## Scenario: the agent still cites redacted/forgotten content

1. Write a memory containing PII, redact it, forget another memory.
2. Inspect each memory: the redacted/forgotten memory shows
   `[redacted]`/`[forgotten]` content and a version/ledger trail.
3. The ledger (`lm.export()` or `lumind export`) shows the events
   (`memory.redacted`, `memory.forgotten`, …) in order.

## Scenario: a pack excluded a memory

1. Pack a query and look at the manifest: `packed.manifest.items` (included)
   vs `packed.manifest.excluded` (excluded by budget, dedupe, policy).
2. Use `lm.list()` / `lm.inspect(id)` to find why a memory was excluded
   (budget, non-active status, scope mismatch).

Start from the CLI for the fastest loop:

```bash
node packages/cli/src/cli.ts init --db ./memory.db
node packages/cli/src/cli.ts inspect <id> --db ./memory.db
node packages/cli/src/cli.ts audit --db ./memory.db
```

See also `docs/troubleshooting.md` for hash fallback, single-writer limits and
projection drift.
