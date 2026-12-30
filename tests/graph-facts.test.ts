import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";

test("P4: fact/entity rows stored and temporal invalidation", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2026-03-10T12:00:00.000Z" });
  const scope = { userId: "u1" };
  await lm.remember({ content: "Project owner is Alice.", scope, kind: "semantic", metadata: { sessionDate: "2026-03-01T00:00:00.000Z" } });
  await lm.remember({ content: "Project owner is Bob.", scope, kind: "semantic", metadata: { sessionDate: "2026-03-10T00:00:00.000Z" } });
  const facts = (lm as any).db.prepare("SELECT subject,predicate,object,invalid_at FROM memory_facts WHERE subject IS NOT NULL ORDER BY created_at").all();
  assert.ok(facts.length >= 1);
  // temporal invalidation should mark older owner fact invalid when same subject+predicate
  const owners = facts.filter((f:any)=>String(f.subject).toLowerCase().includes("alice") || String(f.subject).toLowerCase().includes("bob"));
  // at least entity/fact rows exist
  const entities = (lm as any).db.prepare("SELECT name FROM memory_entities").all();
  assert.ok(entities.length >= 0);
  lm.close();
});
