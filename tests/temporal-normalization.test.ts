import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";

test("P2: extraction and temporal normalization", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2026-03-10T12:00:00.000Z" });
  const scope = { userId: "u1" };
  const r = await lm.remember({ content: "I joined Book Lovers Unite two weeks ago and attended 3 meetups.", scope, kind: "episodic" });
  const sig = (r.memory.metadata as any).signals;
  assert.ok(sig);
  assert.ok(sig.timePhrases.includes("two weeks ago"));
  assert.ok(sig.normalizedDates.includes("2026-02-24"));
  assert.ok(sig.numbers.includes("3"));
  // graph facts stored
  const rows = (lm as any).db.prepare("SELECT kind, value_text FROM memory_facts WHERE kind='date_normalized'").all();
  assert.ok(rows.some((x:any)=>x.value_text==="2026-02-24"));
  lm.close();
});
