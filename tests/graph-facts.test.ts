import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";

test("P4: attribute facts temporally invalidate while entity mentions stay active", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2026-03-10T12:00:00.000Z" });
  const scope = { userId: "u1" };
  await lm.remember({
    content: "Project owner is Alice. I also emailed NovaTech.",
    scope,
    kind: "semantic",
    metadata: { sessionDate: "2026-03-01T00:00:00.000Z" },
  });
  await lm.remember({
    content: "Project owner is Bob. NovaTech sent the contract.",
    scope,
    kind: "semantic",
    metadata: { sessionDate: "2026-03-10T00:00:00.000Z" },
  });

  // Attribute facts: Alice row MUST be invalidated, Bob row MUST stay active.
  const attrs = (lm as any).db
    .prepare("SELECT subject, predicate, object, invalid_at FROM memory_facts WHERE kind = 'attribute' AND subject = 'project owner' ORDER BY valid_at ASC")
    .all() as { subject: string; predicate: string; object: string; invalid_at: string | null }[];
  assert.equal(attrs.length, 2, "both attribute facts stored");
  assert.equal(attrs[0]?.object, "Alice");
  assert.ok(attrs[0]?.invalid_at !== null, "older Alice attribute fact is temporally invalidated");
  assert.equal(attrs[1]?.object, "Bob");
  assert.equal(attrs[1]?.invalid_at, null, "newer Bob attribute fact stays active");

  // Entity mentions: BOTH NovaTech mentions MUST remain active (no silent erasure!).
  const mentions = (lm as any).db
    .prepare("SELECT value_text, invalid_at FROM memory_facts WHERE kind = 'entity' AND LOWER(value_text) LIKE '%novatech%'")
    .all() as { value_text: string; invalid_at: string | null }[];
  assert.equal(mentions.length, 2, "both entity mentions stored");
  assert.ok(mentions.every((m) => m.invalid_at === null), "entity mentions are never invalidated by later mentions");

  await lm.close();
});
