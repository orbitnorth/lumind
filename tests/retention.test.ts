import test from "node:test";
import assert from "node:assert/strict";
import { createLumind, LumindError, simulateRetention, utilityScore, type RetentionItem } from "../packages/sdk/src/index.ts";
import { daysAgo, fixedClock } from "./helpers.ts";

const NOW = "2026-01-01T00:00:00.000Z";

function item(partial: Partial<RetentionItem> & { id: string }): RetentionItem {
  return {
    content: `content of ${partial.id}`,
    createdAt: daysAgo(10, NOW),
    lastUsedAt: null,
    useCount: 0,
    importance: 0.5,
    quality: 0.8,
    ...partial,
  };
}

test("retention: utility keeps an old-but-useful memory that FIFO evicts", () => {
  const items = [
    item({ id: "ancient-1", createdAt: daysAgo(300, NOW), useCount: 0, importance: 0.1, quality: 0.2 }),
    item({ id: "ancient-2", createdAt: daysAgo(280, NOW), useCount: 0, importance: 0.1, quality: 0.2 }),
    item({ id: "old-useful", createdAt: daysAgo(120, NOW), lastUsedAt: daysAgo(1, NOW), useCount: 20, importance: 0.9, quality: 0.95 }),
    item({ id: "fresh-ok", createdAt: daysAgo(2, NOW), lastUsedAt: daysAgo(2, NOW), useCount: 2, importance: 0.5, quality: 0.8 }),
  ];

  const utility = simulateRetention(items, { capacity: 2, now: NOW, policy: "utility" });
  const fifo = simulateRetention(items, { capacity: 2, now: NOW, policy: "fifo" });

  assert.ok(utility.wouldKeep.some((k) => k.id === "old-useful"), "utility keeps the old but useful memory");
  assert.ok(!fifo.wouldKeep.some((k) => k.id === "old-useful"), "FIFO evicts the oldest-used memory");
  assert.ok(fifo.wouldForget.some((f) => f.id === "old-useful"));
  assert.ok(utility.wouldForget.some((f) => f.id === "ancient-1"));
});

test("retention: repeated accesses to junk do not buy retention (poison guard)", () => {
  const poison = item({ id: "poison", createdAt: daysAgo(0, NOW), lastUsedAt: NOW, useCount: 100, importance: 1, quality: 0.05 });
  const clean = item({ id: "clean", createdAt: daysAgo(20, NOW), lastUsedAt: daysAgo(5, NOW), useCount: 5, importance: 0.5, quality: 0.9 });
  assert.ok(
    utilityScore(clean, NOW) > utilityScore(poison, NOW),
    `clean ${utilityScore(clean, NOW).toFixed(3)} > poison ${utilityScore(poison, NOW).toFixed(3)}`,
  );
});

test("retention: simulation is read-only and does not change stored memories", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock(NOW).now });
  const a = await lm.remember({ content: "Old but important fact.", scope: { userId: "u" }, importance: 0.9 });
  await lm.remember({ content: "Fresh low-value note.", scope: { userId: "u" }, importance: 0.1 });

  const first = await lm.simulateRetention({ capacity: 1, policy: "utility" });
  const second = await lm.simulateRetention({ capacity: 1, policy: "utility" });
  assert.deepEqual(first.wouldForget.map((f) => f.id), second.wouldForget.map((f) => f.id));
  assert.equal((await lm.inspect(a.memory.id)).memory.status, "active");

  const fifo = await lm.simulateRetention({ capacity: 1, policy: "fifo" });
  assert.equal(fifo.policy, "fifo");
  await lm.close();
});

test("retention enforcement: dry-run is the default and writes nothing", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock(NOW).now });
  const keep = await lm.remember({ content: "Important current fact.", scope: { userId: "u" }, importance: 0.95 });
  const drop = await lm.remember({ content: "Stale low-value note.", scope: { userId: "u" }, importance: 0.05 });
  const ledgerBefore = (await lm.ledger({ limit: 1000 })).length;

  const preview = await lm.enforceRetention({ capacity: 1 }); // dryRun omitted
  assert.equal(preview.dryRun, true);
  assert.equal(preview.forgotten.length, 0);
  assert.ok(preview.wouldForget.some((f) => f.id === drop.memory.id));
  assert.ok(!preview.wouldForget.some((f) => f.id === keep.memory.id));
  assert.ok(preview.tokensFreed > 0);

  assert.equal((await lm.ledger({ limit: 1000 })).length, ledgerBefore, "dry-run appends no ledger events");
  assert.equal((await lm.inspect(drop.memory.id)).memory.status, "active");
  await lm.close();
});

test("retention enforcement: real run forgets losers and ledgers one aggregate event", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock(NOW).now });
  const keep = await lm.remember({ content: "Important current fact.", scope: { userId: "u" }, importance: 0.95 });
  const drop = await lm.remember({ content: "Stale low-value note.", scope: { userId: "u" }, importance: 0.05 });

  const report = await lm.enforceRetention({ capacity: 1, policy: "utility", dryRun: false, reason: "test enforcement" });
  assert.deepEqual(report.forgotten, [drop.memory.id]);
  assert.equal((await lm.inspect(keep.memory.id)).memory.status, "active");
  assert.equal((await lm.inspect(drop.memory.id)).memory.status, "forgotten");

  const events = await lm.ledger({ limit: 1000 });
  const enforced = events.filter((e) => e.event === "retention.enforced");
  assert.equal(enforced.length, 1);
  assert.deepEqual((enforced[0]?.payload as { forgotten: string[] }).forgotten, [drop.memory.id]);
  assert.ok(events.some((e) => e.event === "memory.forgotten" && e.entityId === drop.memory.id));
  const hits = await lm.recall({ query: "low-value note", scope: { userId: "u" } });
  assert.ok(!hits.some((h) => h.memory.id === drop.memory.id), "forgotten memory no longer recalls");
  await lm.close();
});

test("retention enforcement: legal hold refuses the whole run before forgetting anything", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock(NOW).now });
  const held = await lm.remember({ content: "Held contract clause.", scope: { userId: "u" }, importance: 0.01, legalHold: true });
  const other = await lm.remember({ content: "Another low-value note.", scope: { userId: "u" }, importance: 0.05 });
  const important = await lm.remember({ content: "Important current fact.", scope: { userId: "u" }, importance: 0.95 });

  const preview = await lm.enforceRetention({ capacity: 2 });
  assert.deepEqual(preview.skippedLegalHold, [held.memory.id]);

  await assert.rejects(
    () => lm.enforceRetention({ capacity: 2, dryRun: false }),
    (err: unknown) => err instanceof LumindError && err.code === "policy_denied",
  );
  // Nothing was forgotten: the refusal happens before any write.
  assert.equal((await lm.inspect(held.memory.id)).memory.status, "active");
  assert.equal((await lm.inspect(other.memory.id)).memory.status, "active");
  assert.equal((await lm.inspect(important.memory.id)).memory.status, "active");
  await lm.close();
});

test("retention enforcement: scope limits candidates and hard mode tombstones", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock(NOW).now });
  await lm.remember({ content: "Scoped important fact.", scope: { userId: "u1" }, importance: 0.95 });
  const drop = await lm.remember({ content: "Scoped stale note.", scope: { userId: "u1" }, importance: 0.05 });
  const untouched = await lm.remember({ content: "Other scope stale note.", scope: { userId: "u2" }, importance: 0.01 });

  const report = await lm.enforceRetention({ capacity: 1, scope: { userId: "u1" }, dryRun: false, mode: "hard" });
  assert.deepEqual(report.forgotten, [drop.memory.id]);
  const droppedMemory = (await lm.inspect(drop.memory.id)).memory;
  assert.equal(droppedMemory.status, "forgotten");
  assert.equal(droppedMemory.content, "[forgotten]");
  assert.equal((await lm.inspect(untouched.memory.id)).memory.status, "active");

  await assert.rejects(
    () => lm.enforceRetention({ capacity: -1 }),
    (err: unknown) => err instanceof LumindError && err.code === "invalid_request",
  );
  await lm.close();
});
