import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("manifest: sections, token accounting, cache prefix and cost arithmetic", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const scope = { userId: "u1" };
  await lm.remember({ content: "Pinned plan fact.", scope, metadata: { pin: true }, importance: 0.9 });
  for (let i = 0; i < 8; i++) {
    await lm.remember({
      content: `Memory ${i}: the deployment process has rollback steps and a canary phase.`,
      scope,
      kind: i % 2 === 0 ? "procedural" : "semantic",
    });
  }

  const packed = await lm.pack({ query: "deployment rollback canary", scope, budgetTokens: 120, outputTokens: 250 });

  assert.equal(packed.manifest.manifestVersion, 1);
  assert.ok(packed.manifest.used <= 120);
  assert.equal(packed.manifest.used, packed.tokens);
  assert.ok(packed.manifest.items.every((i) => i.position >= 1 && i.position <= packed.manifest.items.length));
  assert.ok(packed.manifest.cache.prefixHitTokens > 0, "pinned items form a cacheable prefix");
  assert.ok(packed.manifest.cache.estimatedSavingsUsd >= 0);
  assert.equal(packed.manifest.embedding.provider, "hash");
  assert.equal(packed.manifest.embedding.fallback, true);

  const cost = packed.manifest.cost;
  assert.ok(Math.abs(cost.totalUsd - (cost.inputUsd + cost.cachedInputUsd + cost.outputUsd)) < 1e-12);
  assert.equal(cost.prices.inputPerMTok, 3);
  assert.equal(cost.prices.cachedInputPerMTok, 0.3);
  assert.equal(cost.prices.outputPerMTok, 15);
  assert.ok(cost.note.length > 0);

  assert.ok(packed.manifest.sections.some((s) => s.name === "pinned"));
  assert.ok(packed.manifest.excluded.length > 0, "tight budget produces exclusions with reasons");

  // The pack is persisted: inspect() can replay it for an included memory.
  const first = packed.items[0]!;
  const info = await lm.inspect(first.memoryId);
  const retrieval = info.retrievals.find((r) => r.eventId === packed.manifest.requestId);
  assert.ok(retrieval);
  assert.equal(retrieval.included, true);
  assert.equal(retrieval.section, first.section);
  await lm.close();
});

test("manifest: custom prices flow through and are reported", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now, cost: { inputPerMTok: 10, cachedInputPerMTok: 1, outputPerMTok: 30 } });
  await lm.remember({ content: "A fact for cost accounting.", scope: { userId: "u" } });
  const packed = await lm.pack({ query: "cost accounting", scope: { userId: "u" }, budgetTokens: 60, outputTokens: 100 });
  assert.equal(packed.manifest.cost.prices.inputPerMTok, 10);
  assert.equal(packed.manifest.cost.prices.outputPerMTok, 30);
  await lm.close();
});
