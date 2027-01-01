import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";
import { createInMemoryAdapter } from "../packages/adapters/src/memory.ts";

const scope = { userId: "u1" };

test("projection: verify detects drift and reindex repairs it", async () => {
  const adapter = createInMemoryAdapter();
  const lm = createLumind({ dbPath: ":memory:", adapter });
  const a = await lm.remember({ content: "User likes tea", scope, source: { kind: "user" } });
  const b = await lm.remember({ content: "User likes coffee", scope, source: { kind: "user" } });

  const clean = await lm.verifyProjection({ scope });
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.missingInAdapter, []);

  // Simulate drift: remove one entry from adapter.
  await adapter.delete(a.memory.id);
  const drift = await lm.verifyProjection({ scope });
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.missingInAdapter, [a.memory.id]);

  const dry = await lm.reindexAdapter({ scope, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, 2); // would write both non-forgotten
  const stillDrift = await lm.verifyProjection({ scope });
  assert.equal(stillDrift.ok, false); // dry run didn't mutate

  const fixed = await lm.reindexAdapter({ scope });
  assert.equal(fixed.dryRun, false);
  assert.equal(fixed.written, 2);
  const after = await lm.verifyProjection({ scope });
  assert.equal(after.ok, true);
  assert.deepEqual(after.missingInAdapter, []);

  // Forgotten memory should be removed from adapter by reindex.
  await lm.forget(b.memory.id, { reason: "test", mode: "soft" });
  // force it back into adapter to simulate stale projection
  await adapter.write({ ...b.memory, status: "active" });
  const drift2 = await lm.verifyProjection({ scope });
  assert.equal(drift2.ok, false);
  assert.ok(drift2.forgottenInAdapter.includes(b.memory.id));
  const fixed2 = await lm.reindexAdapter({ scope, prune: true });
  assert.ok(fixed2.deleted >= 1);
  const after2 = await lm.verifyProjection({ scope });
  assert.equal(after2.ok, true);
  await lm.close();
});

test("projection: reindex requires adapter", async () => {
  const lm = createLumind({ dbPath: ":memory:" });
  await assert.rejects(() => lm.reindexAdapter(), /no adapter configured/);
  await assert.rejects(() => lm.verifyProjection(), /no adapter configured/);
  await lm.close();
});
test("projection: mirror failure is recorded in ledger (source of truth preserved)", async () => {
  const adapter = createInMemoryAdapter();
  const lm = createLumind({ dbPath: ":memory:", adapter });
  // Make adapter fail on next write.
  adapter.write = async () => { throw new Error("boom"); };
  await assert.rejects(
    () => lm.remember({ content: "will drift", scope, source: { kind: "user" } }),
    (err) => err && err.code === "adapter_unavailable" && /reindexAdapter/.test(err.message),
  );
  // Ledger kept the memory.
  const memories = await lm.list({ scope, status: "all" });
  assert.equal(memories.length, 1);
  assert.equal(memories[0].content, "will drift");
  const events = await lm.ledger({ limit: 50 });
  assert.ok(events.some((e) => e.event === "projection.sync_failed" && e.payload.op === "write"));
  await lm.close();
});