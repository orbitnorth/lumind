import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedService } from "../apps/hosted/src/api.ts";
import { generateApiKey } from "../apps/hosted/src/auth.ts";
import { buildStripeMeterEvent, createStripeMeterForwarder, type MeterForwarder } from "../apps/hosted/src/billing.ts";
import { InMemoryHostedStore, type UsageEvent } from "../apps/hosted/src/store.ts";

const meters = { writes: "lumind_writes", packedTokens: "lumind_packed_tokens" };

test("billing: stripe meter event payload carries the usage id as identifier", () => {
  const event: UsageEvent = {
    id: "use_123", tenantId: "ten_1", projectId: "prj_1", apiKeyId: "key_1", agentId: null,
    kind: "pack", writes: 0, packedTokens: 4321, idempotencyKey: "req-9",
    createdAt: "2026-12-31T00:00:00.000Z",
  };
  const payload = buildStripeMeterEvent(event, "cus_42", meters);
  assert.equal(payload.identifier, "use_123");
  assert.equal(payload.event_name, "lumind_packed_tokens");
  assert.equal(payload.payload.stripe_customer_id, "cus_42");
  assert.equal(payload.payload.value, "4321");
  assert.equal(payload.timestamp, Math.floor(Date.parse(event.createdAt) / 1000));
});

test("billing: stripe forwarder posts form-encoded meter events with auth", async () => {
  const seen: Array<{ url: string; auth: string; body: string }> = [];
  const forwarder = createStripeMeterForwarder({
    secretKey: "sk_test_secret",
    meters,
    fetchFn: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization, body: init.body });
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });
  const event: UsageEvent = {
    id: "use_9", tenantId: "ten_1", projectId: "prj_1", apiKeyId: null, agentId: null,
    kind: "write", writes: 1, packedTokens: 0, idempotencyKey: null,
    createdAt: "2026-12-31T00:00:00.000Z",
  };
  await forwarder.forward(event, "cus_9");
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.url, /\/billing\/meter_events$/);
  assert.equal(seen[0]!.auth, "Bearer sk_test_secret");
  assert.match(seen[0]!.body, /identifier=use_9/);
  assert.match(seen[0]!.body, /payload%5Bstripe_customer_id%5D=cus_9/);
});

test("billing: api forwards each non-deduped meter event exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-billing-"));
  const store = new InMemoryHostedStore();
  const forwarded: Array<{ id: string; kind: string }> = [];
  const billing: MeterForwarder = {
    async forward(event, stripeCustomerId) {
      assert.equal(stripeCustomerId, "cus_live_1");
      forwarded.push({ id: event.id, kind: event.kind });
    },
  };
  const service = createHostedService({ store, dataDir: join(dir, "data"), embedding: "hash", billing });
  try {
    const tenant = await store.createTenant("Billing Co");
    tenant.stripeCustomerId = "cus_live_1";
    const project = await store.createProject({ tenantId: tenant.id, name: "P" });
    const gen = generateApiKey();
    await store.createApiKey({
      tenantId: tenant.id, projectId: project.id, agentId: null, name: "writer",
      prefix: gen.prefix, keyHash: gen.keyHash, scopes: ["admin"], expiresAt: null,
    });
    const headers = { authorization: `Bearer ${gen.plainKey}` };
    const body = { content: "Billable write fact.", idempotencyKey: "bill-1" };
    const first = await service.handle({ method: "POST", path: "/v1/memories", headers, body });
    assert.equal(first.status, 201);
    const replay = await service.handle({ method: "POST", path: "/v1/memories", headers, body });
    assert.equal(replay.status, 201);
    const packed = await service.handle({ method: "POST", path: "/v1/pack", headers, body: { query: "billable write fact", budgetTokens: 400 } });
    assert.equal(packed.status, 200);
    assert.deepEqual(forwarded.map((f) => f.kind), ["write", "pack"]);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
