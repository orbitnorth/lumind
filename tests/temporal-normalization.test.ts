import test from "node:test";
import assert from "node:assert/strict";
import { createLumind, normalizeRelativeDate } from "../packages/sdk/src/index.ts";

test("P2: extraction and calendar-accurate temporal normalization", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2026-03-10T12:00:00.000Z" });
  const scope = { userId: "u1" };
  const r = await lm.remember({ content: "I joined Book Lovers Unite two weeks ago and attended 3 meetups.", scope, kind: "episodic" });
  const sig = (r.memory.metadata as any).signals;
  assert.ok(sig);
  assert.ok(sig.timePhrases.includes("two weeks ago"));
  assert.ok(sig.normalizedDates.includes("2026-02-24"));
  assert.ok(sig.numbers.includes("3"));

  // Calendar math checks
  assert.equal(normalizeRelativeDate("last month", "2023/03/31 (Fri) 10:00"), "2023-02-28");
  assert.equal(normalizeRelativeDate("last year", "2024-02-29T00:00:00Z"), "2023-02-28");
  assert.equal(normalizeRelativeDate("three weeks ago", "2023/05/22 (Mon) 09:38"), "2023-05-01");
  assert.equal(normalizeRelativeDate("last monday", "2023/05/24 (Wed) 14:00"), "2023-05-22");
  // Day-first timestamps (e.g. LoCoMo "1:56 pm on 8 May, 2023")
  assert.equal(normalizeRelativeDate("yesterday", "1:56 pm on 8 May, 2023"), "2023-05-07");
  assert.equal(normalizeRelativeDate("last week", "12:05 am on 25 May, 2023"), "2023-05-18");

  // Signals stored even when ONLY relative time phrases exist (no digits/entities).
  const r2 = await lm.remember({
    content: "i broke the vase yesterday morning.",
    scope,
    kind: "episodic",
    metadata: { sessionDate: "2023/05/22 (Mon) 18:10" },
  });
  const sig2 = (r2.memory.metadata as any).signals;
  assert.ok(sig2, "signals extracted for relative-only text");
  assert.ok(sig2.normalizedDates.includes("2023-05-21"));

  // Packed context surfaces inline resolved date for temporal queries.
  const packed = await lm.pack({
    query: "When did I break the vase?",
    scope,
    budgetTokens: 200,
  });
  assert.match(packed.context, /2023-05-22/);
  assert.match(packed.context, /resolved: "yesterday"=2023-05-21/);

  // graph facts stored
  const rows = await (lm as any).db.all("SELECT kind, value_text FROM memory_facts WHERE kind='date_normalized'");
  assert.ok(rows.some((x: any) => x.value_text === "2026-02-24"));
  assert.ok(rows.some((x: any) => x.value_text === "2023-05-21"));
  await lm.close();
});
