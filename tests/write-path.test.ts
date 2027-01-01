import test from "node:test";
import assert from "node:assert/strict";
import { createInMemoryAdapter, createLumind, LumindError } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("write path: remember persists provenance and reads are scope-isolated", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const r = await lm.remember({
    content: "User prefers dark mode.",
    scope: { userId: "u1" },
    source: { kind: "chat", trust: "trusted" },
    importance: 0.7,
  });
  assert.equal(r.memory.status, "active");
  assert.equal(r.memory.version, 1);
  assert.equal(r.memory.scope.userId, "u1");
  assert.equal(r.memory.source?.kind, "chat");
  assert.equal(r.memory.importance, 0.7);
  assert.equal(r.duplicateOf, null);

  const sameScope = await lm.recall({ query: "dark mode preference", scope: { userId: "u1" } });
  assert.equal(sameScope.length, 1);
  const otherScope = await lm.recall({ query: "dark mode preference", scope: { userId: "u2" } });
  assert.equal(otherScope.length, 0);
  await lm.close();
});

test("write path: exact duplicate is idempotent, not a second row", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const first = await lm.remember({ content: "Acme uses SSO.", scope: { orgId: "acme" } });
  const second = await lm.remember({ content: "  Acme   uses SSO. ", scope: { orgId: "acme" } });
  assert.equal(second.memory.id, first.memory.id);
  assert.equal(second.duplicateOf, first.memory.id);
  const hits = await lm.recall({ query: "SSO", scope: { orgId: "acme" } });
  assert.equal(hits.length, 1);
  const info = await lm.inspect(first.memory.id);
  assert.ok(info.ledger.some((l) => l.event === "memory.duplicate_detected"));
  await lm.close();
});

test("write path: PII is masked by policy and TTL expires reads", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now, policy: { ttlDays: 1 } });
  const r = await lm.remember({ content: "Contact jane@acme.example about the contract.", scope: { userId: "u1" } });
  assert.match(r.memory.content, /\[redacted:email\]/);
  assert.equal(r.memory.sensitivity, "pii");
  assert.ok(r.memory.expiredAt);

  const before = await lm.recall({ query: "contact contract", scope: { userId: "u1" } });
  assert.equal(before.length, 1);
  clock.advance(2 * 86_400_000);
  const after = await lm.recall({ query: "contact contract", scope: { userId: "u1" } });
  assert.equal(after.length, 0);

  // ISO dates (e.g. 2023-05-07) must never be redacted as phone numbers.
  const dated = await lm.remember({
    content: "Event happened on 2023-05-07; callback 415-555-0199.",
    scope: { userId: "u1" },
  });
  assert.match(dated.memory.content, /2023-05-07/);
  assert.match(dated.memory.content, /\[redacted:phone\]/);
  await lm.close();
});

test("write path: policy denials map to LumindError codes", async () => {
  const strictScope = createLumind({ dbPath: ":memory:", policy: { requireScope: true } });
  await assert.rejects(
    () => strictScope.remember({ content: "no scope here" }),
    (err: unknown) => err instanceof LumindError && err.code === "policy_denied",
  );
  await strictScope.close();

  const sizeCapped = createLumind({ dbPath: ":memory:", policy: { maxMemoryTokens: 3 } });
  await assert.rejects(
    () => sizeCapped.remember({ content: "This content is definitely longer than three tokens." }),
    (err: unknown) => err instanceof LumindError && err.code === "budget_exceeded",
  );
  await sizeCapped.close();

  const invalid = createLumind({ dbPath: ":memory:" });
  await assert.rejects(
    () => invalid.remember({ content: "   " }),
    (err: unknown) => err instanceof LumindError && err.code === "invalid_request",
  );
  await invalid.close();
});

test("write path: ledger keeps history and the adapter mirrors writes and deletes", async () => {
  const adapter = createInMemoryAdapter();
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now, adapter });
  const r = await lm.remember({ content: "Adapter mirror test.", scope: { agentId: "a1" } });
  const mirrored = await adapter.get(r.memory.id);
  assert.equal(mirrored?.content, "Adapter mirror test.");

  await lm.forget(r.memory.id, { reason: "test cleanup" });
  assert.equal(await adapter.get(r.memory.id), null);

  const info = await lm.inspect(r.memory.id);
  assert.equal(info.memory.status, "forgotten");
  assert.ok(info.ledger.some((l) => l.event === "memory.forgotten"));
  assert.ok(info.ledger.some((l) => l.event === "memory.remembered"));
  const ids = info.ledger.map((l) => l.id);
  assert.deepEqual([...ids].sort((a, b) => b - a), ids, "ledger ids are descending (newest first) and strictly increasing in insert order");
  await lm.close();
});
