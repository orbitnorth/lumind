import test from "node:test";
import assert from "node:assert/strict";
import { createLumind, simulateRetention, utilityScore, type RetentionItem } from "../packages/sdk/src/index.ts";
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
  lm.close();
});
