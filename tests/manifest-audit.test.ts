import test from "node:test";
import assert from "node:assert/strict";
import { createLumind, diffManifests, formatManifest } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("manifest replay + diff + audit bundle", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock("2026-01-01T00:00:00.000Z").now });
  await lm.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  await lm.remember({ content: "Customer timezone is CET.", scope: { userId: "u1" } });

  const p1 = await lm.pack({ query: "How should I invoice?", scope: { userId: "u1" }, budgetTokens: 200 });
  const p2 = await lm.pack({ query: "What timezone?", scope: { userId: "u1" }, budgetTokens: 200 });

  const got = await lm.getManifest(p1.manifest.requestId);
  assert.ok(got);
  assert.equal(got?.requestId, p1.manifest.requestId);
  const lines = formatManifest(got!);
  assert.ok(lines.some((l) => l.includes("manifest ")));

  const listed = await lm.listManifests({ limit: 10 });
  assert.equal(listed.length, 2);
  assert.ok(listed.some((m) => m.requestId === p1.manifest.requestId));

  const diff = diffManifests(p1.manifest, p2.manifest);
  assert.equal(diff.a.requestId, p1.manifest.requestId);
  assert.equal(diff.b.requestId, p2.manifest.requestId);
  assert.ok(Array.isArray(diff.added));
  assert.ok(Array.isArray(diff.removed));

  const audit = await lm.auditBundle({ scope: { userId: "u1" }, limitManifests: 10, limitLedger: 50 });
  assert.equal(audit.scope?.userId, "u1");
  assert.equal(audit.memories.length, 2);
  assert.equal(audit.manifests.length, 2);
  assert.ok(audit.ledger.length > 0);
  assert.ok(audit.health.total >= 2);

  await lm.close();
});