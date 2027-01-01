import test from "node:test";
import assert from "node:assert/strict";
import { createLumind, LumindError } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("forget: soft forget removes from reads but keeps the audit trail", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const r = await lm.remember({ content: "The customer's backup contact is Sam.", scope: { userId: "u1" } });
  await lm.forget(r.memory.id, { reason: "customer request" });

  const hits = await lm.recall({ query: "backup contact", scope: { userId: "u1" } });
  assert.equal(hits.length, 0);
  const packed = await lm.pack({ query: "backup contact", scope: { userId: "u1" }, budgetTokens: 60 });
  assert.ok(!packed.context.includes("Sam"));

  const info = await lm.inspect(r.memory.id);
  assert.equal(info.memory.status, "forgotten");
  assert.ok(info.ledger.some((l) => l.event === "memory.forgotten"));
  assert.ok(info.ledger.some((l) => l.event === "memory.remembered"));
  await lm.close();
});

test("forget: hard forget redacts content, reason stays in the ledger", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const r = await lm.remember({ content: "Secret-ish note for hard deletion.", scope: { userId: "u1" } });
  await lm.forget(r.memory.id, { reason: "right to erasure", mode: "hard" });
  const info = await lm.inspect(r.memory.id);
  assert.equal(info.memory.content, "[forgotten]");
  assert.deepEqual(info.memory.metadata, {});
  const forgetEvent = info.ledger.find((l) => l.event === "memory.forgotten");
  assert.ok(forgetEvent);
  assert.equal((forgetEvent.payload as { reason?: string }).reason, "right to erasure");
  assert.ok(!JSON.stringify(info.ledger).includes("Secret-ish"));
  await lm.close();
});

test("forget: legal hold is refused, unknown ids are not found, double forget conflicts", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const held = await lm.remember({ content: "Retained for a legal matter.", scope: { userId: "u1" }, legalHold: true });
  await assert.rejects(
    () => lm.forget(held.memory.id, { reason: "user asked" }),
    (err: unknown) => err instanceof LumindError && err.code === "policy_denied",
  );

  await assert.rejects(
    () => lm.forget("mem_does_not_exist", { reason: "x" }),
    (err: unknown) => err instanceof LumindError && err.code === "not_found",
  );

  const normal = await lm.remember({ content: "Normal memory.", scope: { userId: "u1" } });
  await lm.forget(normal.memory.id, { reason: "first" });
  await assert.rejects(
    () => lm.forget(normal.memory.id, { reason: "second" }),
    (err: unknown) => err instanceof LumindError && err.code === "conflict",
  );

  await assert.rejects(
    () => lm.forget(held.memory.id, { reason: "" }),
    (err: unknown) => err instanceof LumindError && err.code === "invalid_request",
  );
  await lm.close();
});
