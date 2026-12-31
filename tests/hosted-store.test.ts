import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiKeyCache,
  authenticate,
  generateApiKey,
  hasScope,
  requireScope,
} from "../apps/hosted/src/auth.ts";
import { CONTROL_PLANE_DDL } from "../apps/hosted/src/schema.ts";
import { InMemoryHostedStore, effectiveQuotas } from "../apps/hosted/src/store.ts";

test("hosted schema: every control table carries tenant isolation + RLS", () => {
  for (const table of ["projects", "agents", "api_keys", "usage_events", "project_sequences"]) {
    assert.match(CONTROL_PLANE_DDL, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(CONTROL_PLANE_DDL, new RegExp(`CREATE POLICY tenant_isolation ON ${table}`));
  }
  assert.match(CONTROL_PLANE_DDL, /tenant_id TEXT NOT NULL/);
  assert.match(CONTROL_PLANE_DDL, /CREATE UNIQUE INDEX IF NOT EXISTS uq_usage_idempotency/);
  assert.match(CONTROL_PLANE_DDL, /api_key_auth_lookup/);
  assert.match(CONTROL_PLANE_DDL, /CREATE EXTENSION IF NOT EXISTS vector/);
});

test("hosted auth: keys are hashed at rest, scoped, expirable and revocable", async () => {
  const store = new InMemoryHostedStore();
  const tenant = await store.createTenant("Acme");
  const project = await store.createProject({ tenantId: tenant.id, name: "Support agent" });
  const { plainKey, prefix, keyHash } = generateApiKey();
  assert.equal(plainKey.startsWith("lm_live_"), true);
  assert.equal(prefix.startsWith("lm_live_"), true);
  assert.match(keyHash, /^[0-9a-f]{64}$/);

  const record = await store.createApiKey({
    tenantId: tenant.id, projectId: project.id, agentId: null, name: "ci",
    prefix, keyHash, scopes: ["read", "write"], expiresAt: null,
  });
  assert.notEqual((record as unknown as Record<string, unknown>).plainKey, plainKey);
  assert.equal(JSON.stringify(record).includes(plainKey), false);

  const cache = new ApiKeyCache();
  const now = () => "2026-12-31T00:00:00.000Z";
  const principal = await authenticate(store, cache, plainKey, { now });
  assert.equal(principal.projectId, project.id);
  assert.equal(hasScope(record, "read"), true);
  assert.equal(hasScope(record, "write"), true);
  assert.equal(hasScope(record, "admin"), false);
  assert.throws(() => requireScope(principal, "admin"), /requires the "admin" scope/);

  await assert.rejects(() => authenticate(store, cache, "lm_live_wrong"), /unknown API key/);
  await assert.rejects(() => authenticate(store, cache, null), /missing API key/);

  await store.revokeApiKey(tenant.id, record.id, now());
  cache.evict(keyHash);
  await assert.rejects(() => authenticate(store, cache, plainKey, { now }), /revoked/);

  const expiring = generateApiKey();
  const expRecord = await store.createApiKey({
    tenantId: tenant.id, projectId: project.id, agentId: null, name: "short",
    prefix: expiring.prefix, keyHash: expiring.keyHash, scopes: ["read"],
    expiresAt: "2026-01-01T00:00:00.000Z",
  });
  assert.ok(expRecord.id);
  await assert.rejects(
    () => authenticate(store, new ApiKeyCache(), expiring.plainKey, { now }),
    /expired/,
  );
});

test("hosted auth: validation is cached (store hit once per TTL window)", async () => {
  const store = new InMemoryHostedStore();
  let lookups = 0;
  const original = store.getApiKeyByHash.bind(store);
  store.getApiKeyByHash = async (hash: string) => { lookups++; return original(hash); };
  const tenant = await store.createTenant("Cache Co");
  const project = await store.createProject({ tenantId: tenant.id, name: "P" });
  const { plainKey, prefix, keyHash } = generateApiKey();
  await store.createApiKey({
    tenantId: tenant.id, projectId: project.id, agentId: null, name: "k",
    prefix, keyHash, scopes: ["read"], expiresAt: null,
  });
  const cache = new ApiKeyCache();
  const now = () => "2026-12-31T00:00:00.000Z";
  await authenticate(store, cache, plainKey, { now });
  await authenticate(store, cache, plainKey, { now });
  assert.equal(lookups, 1);
});

test("hosted store: usage recording is idempotent and totals respect the window", async () => {
  const store = new InMemoryHostedStore();
  const tenant = await store.createTenant("Meter Co");
  const project = await store.createProject({ tenantId: tenant.id, name: "P", plan: "team" });
  const base = {
    tenantId: tenant.id, projectId: project.id, apiKeyId: null, agentId: null,
    kind: "pack" as const, writes: 0, packedTokens: 500, idempotencyKey: "req-1",
    atIso: "2026-12-15T00:00:00.000Z",
  };
  const first = await store.recordUsage(base);
  const replay = await store.recordUsage(base);
  assert.equal(first.deduped, false);
  assert.equal(replay.deduped, true);
  assert.equal(replay.event.id, first.event.id);
  await store.recordUsage({ ...base, idempotencyKey: "req-2", kind: "write", writes: 1, packedTokens: 0, atIso: "2026-12-20T00:00:00.000Z" });
  const totals = await store.usageTotals(tenant.id, project.id, "2026-12-01T00:00:00.000Z");
  assert.deepEqual(totals, { writes: 1, packedTokens: 500, events: 2 });
  const windowed = await store.usageTotals(tenant.id, project.id, "2026-12-18T00:00:00.000Z");
  assert.deepEqual(windowed, { writes: 1, packedTokens: 0, events: 1 });
  assert.equal(effectiveQuotas(project).writes, 100_000);
  assert.equal(effectiveQuotas(project).packedTokens, 2_000_000);
});

const pgUrl = process.env.LUMIND_TEST_PGVECTOR_URL;
test("hosted pg store: migrate + CRUD + RLS isolation (skipped unless LUMIND_TEST_PGVECTOR_URL set)", { skip: !pgUrl }, async () => {
  const [{ PgHostedStore }, pg] = await Promise.all([
    import("../apps/hosted/src/store.ts"),
    import("pg"),
  ]);
  const pool = new pg.Pool({ connectionString: pgUrl });
  try {
    const store = new PgHostedStore(pool);
    await store.migrate();
    await store.migrate(); // idempotent
    const a = await store.createTenant("RLS A");
    const b = await store.createTenant("RLS B");
    const pa = await store.createProject({ tenantId: a.id, name: "A project" });
    await store.createProject({ tenantId: b.id, name: "B project" });

    // As a non-superuser app role with tenant A context, only A's project is visible.
    await pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='lumind_app_test') THEN CREATE ROLE lumind_app_test NOLOGIN; END IF; END $$`);
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO lumind_app_test");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE lumind_app_test");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [a.id]);
      const { rows } = await client.query("SELECT id FROM projects");
      assert.deepEqual(rows.map((r: { id: string }) => r.id), [pa.id]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await store.close();
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }
});
