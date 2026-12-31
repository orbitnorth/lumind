import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedService, type HostedResponse } from "../apps/hosted/src/api.ts";
import { InMemoryHostedStore } from "../apps/hosted/src/store.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "lumind-hosted-"));
  const store = new InMemoryHostedStore();
  const service = createHostedService({
    store,
    dataDir: join(dir, "data"),
    embedding: "hash",
    adminToken: "test-admin-token",
  });
  const call = async (
    method: string,
    path: string,
    opts: { key?: string; admin?: boolean; body?: unknown } = {},
  ): Promise<HostedResponse> => {
    const url = new URL(path, "http://hosted.test");
    const headers: Record<string, string> = {};
    if (opts.admin) headers.authorization = "Bearer test-admin-token";
    else if (opts.key) headers.authorization = `Bearer ${opts.key}`;
    return service.handle({ method, path: url.pathname, query: url.searchParams, headers, body: opts.body });
  };
  return { dir, store, service, call };
}

async function provisionProject(call: ReturnType<typeof setup>["call"], body: Record<string, unknown> = {}) {
  const tenantRes = await call("POST", "/v1/tenants", { admin: true, body: { name: "Acme" } });
  assert.equal(tenantRes.status, 201);
  const tenantId = (tenantRes.json as { tenant: { id: string } }).tenant.id;
  const projectRes = await call("POST", "/v1/projects", { admin: true, body: { tenantId, name: "Support", ...body } });
  assert.equal(projectRes.status, 201);
  const project = (projectRes.json as { project: { id: string } }).project;
  const agentRes = await call("POST", "/v1/agents", { admin: true, body: { tenantId, projectId: project.id, name: "support-bot" } });
  assert.equal(agentRes.status, 201);
  const agent = (agentRes.json as { agent: { id: string } }).agent;
  const mkKey = async (name: string, scopes: string[], agentId?: string) => {
    const res = await call("POST", "/v1/keys", {
      admin: true,
      body: { tenantId, projectId: project.id, ...(agentId ? { agentId } : {}), name, scopes },
    });
    assert.equal(res.status, 201);
    return res.json as { plainKey: string; apiKey: { id: string } };
  };
  return { tenantId, project, agent, mkKey };
}

test("hosted api: provisioning requires admin token; public health/status are open", async () => {
  const { dir, service, call } = setup();
  try {
    assert.equal((await call("POST", "/v1/tenants", { body: { name: "Nope" } })).status, 401);
    assert.equal((await call("GET", "/healthz")).status, 200);
    const status = await call("GET", "/status");
    assert.equal(status.status, 200);
    assert.deepEqual((status.json as { plans: string[] }).plans, ["free", "team", "business", "enterprise"]);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hosted api: scoped keys, agent attribution, metering and idempotency", async () => {
  const { dir, service, call } = setup();
  try {
    const { tenantId, project, agent, mkKey } = await provisionProject(call);
    const admin = await mkKey("admin", ["admin"]);
    const writer = await mkKey("writer", ["write"], agent.id);
    const reader = await mkKey("reader", ["read"]);

    assert.equal((await call("POST", "/v1/memories", { body: { content: "no key" } })).status, 401);
    assert.equal((await call("POST", "/v1/memories", { key: reader.plainKey, body: { content: "reader cannot write" } })).status, 403);

    const created = await call("POST", "/v1/memories", {
      key: writer.plainKey,
      body: { content: "Customer prefers email invoices.", scope: { userId: "usr_1", agentId: "spoofed-agent" } },
    });
    assert.equal(created.status, 201);
    const memory = (created.json as { memory: { id: string; scope: { agentId?: string } } }).memory;
    assert.equal(memory.scope.agentId, agent.id, "agent-bound key must force its agent_id on writes");

    // Idempotent replay: same Idempotency-Key does not double-meter.
    const replay = await call("POST", "/v1/memories", {
      key: writer.plainKey,
      body: { content: "Customer prefers email invoices.", scope: { userId: "usr_1" }, idempotencyKey: "write-1" },
    });
    assert.equal(replay.status, 201);
    const replay2 = await call("POST", "/v1/memories", {
      key: writer.plainKey,
      body: { content: "Customer prefers email invoices.", scope: { userId: "usr_1" }, idempotencyKey: "write-1" },
    });
    assert.equal(replay2.status, 201);

    const packed = await call("POST", "/v1/pack", {
      key: reader.plainKey,
      body: { query: "How does the customer like invoices?", budgetTokens: 800 },
    });
    assert.equal(packed.status, 200);
    assert.ok((packed.json as { tokens: number }).tokens > 0);

    const usage = await call("GET", "/v1/usage", { key: reader.plainKey });
    assert.equal(usage.status, 200);
    const usageJson = usage.json as { used: { writes: number; packedTokens: number }; projectId: string };
    assert.equal(usageJson.projectId, project.id);
    assert.equal(usageJson.used.writes, 2, "first write (no idempotency key) + one deduped replay key = 2 metered writes");
    assert.ok(usageJson.used.packedTokens > 0);

    const listed = await call("GET", "/v1/memories?scope=userId%3Dusr_1", { key: reader.plainKey });
    assert.equal(listed.status, 200);
    assert.ok((listed.json as { count: number }).count >= 1);

    // Forget requires admin.
    assert.equal((await call("DELETE", `/v1/memories/${memory.id}`, { key: writer.plainKey, body: { reason: "cleanup" } })).status, 403);
    const forgotten = await call("DELETE", `/v1/memories/${memory.id}`, { key: admin.plainKey, body: { reason: "cleanup" } });
    assert.equal(forgotten.status, 200);
    assert.equal((forgotten.json as { memory: { status: string } }).memory.status, "forgotten");

    // Revoking the writer key (admin token) takes effect immediately.
    const revoked = await call("DELETE", `/v1/keys/${writer.apiKey.id}`, { admin: true, body: { tenantId } });
    assert.equal(revoked.status, 200);
    assert.equal((revoked.json as { revoked: boolean }).revoked, true);
    assert.equal((await call("POST", "/v1/memories", { key: writer.plainKey, body: { content: "revoked writer" } })).status, 401);
    void admin;
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hosted api: quota hard cap and 80% warnings", async () => {
  const { dir, service, call } = setup();
  try {
    const { mkKey } = await provisionProject(call, { writesQuota: 1, packedTokensQuota: 10_000_000 });
    const writer = await mkKey("writer", ["write"]);
    const first = await call("POST", "/v1/memories", { key: writer.plainKey, body: { content: "One allowed write." } });
    assert.equal(first.status, 201);
    const usage = await call("GET", "/v1/usage", { key: writer.plainKey });
    const warnings = (usage.json as { warnings: string[] }).warnings;
    assert.ok(warnings.some((w) => w.includes("writes quota")), `expected quota warning, got ${JSON.stringify(warnings)}`);
    const second = await call("POST", "/v1/memories", { key: writer.plainKey, body: { content: "Second write must be capped." } });
    assert.equal(second.status, 422);
    assert.equal((second.json as { error: { code: string } }).error.code, "budget_exceeded");
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hosted mcp: remote tools/list parity and scoped tools/call with metering", async () => {
  const { dir, service, call } = setup();
  try {
    const { agent, mkKey } = await provisionProject(call);
    const writer = await mkKey("mcp-writer", ["write"], agent.id);
    const reader = await mkKey("mcp-reader", ["read"]);

    const list = await call("POST", "/mcp", {
      key: reader.plainKey,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    assert.equal(list.status, 200);
    const toolNames = ((list.json as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name);
    assert.ok(toolNames.includes("memory_remember"));
    assert.ok(toolNames.includes("memory_pack"));
    assert.equal(toolNames.length, 16);

    const denied = await call("POST", "/mcp", {
      key: reader.plainKey,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_remember", arguments: { content: "reader must not write" } } },
    });
    assert.equal((denied.json as { error: { code: number } }).error.code, -32003);

    const remembered = await call("POST", "/mcp", {
      key: writer.plainKey,
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_remember", arguments: { content: "MCP stored fact about billing cycles." } } },
    });
    assert.equal(remembered.status, 200);
    assert.match(JSON.stringify(remembered.json), /memory_remember|MCP stored fact|"id":/);

    const usage = await call("GET", "/v1/usage", { key: writer.plainKey });
    assert.equal((usage.json as { used: { writes: number } }).used.writes, 1);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hosted api: project erasure closes the ledger and blocks further access", async () => {
  const { dir, service, call } = setup();
  try {
    const { tenantId, project, mkKey } = await provisionProject(call);
    const admin = await mkKey("admin", ["admin"]);
    const writer = await mkKey("writer", ["write"]);
    assert.equal((await call("POST", "/v1/memories", { key: writer.plainKey, body: { content: "Erase me later please." } })).status, 201);

    const erased = await call("POST", `/v1/projects/${project.id}/erasure`, { key: admin.plainKey, body: {} });
    assert.equal(erased.status, 200);
    assert.equal((erased.json as { erased: boolean }).erased, true);

    const after = await call("POST", "/v1/memories", { key: writer.plainKey, body: { content: "Should be blocked." } });
    assert.equal(after.status, 404);
    void tenantId;
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
