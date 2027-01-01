import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, createSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedService } from "../apps/hosted/src/api.ts";
import { OAuthVerifier } from "../apps/hosted/src/oauth.ts";
import { InMemoryHostedStore } from "../apps/hosted/src/store.ts";

function b64url(buf: Buffer | string): string {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signJwt(payload: Record<string, unknown>, privateKey: import("node:crypto").KeyObject, kid: string): string {
  const header = { alg: "RS256", typ: "JWT", kid };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input);
  signer.end();
  const sig = signer.sign(privateKey);
  return `${input}.${b64url(sig)}`;
}

async function withJwksServer(jwk: Record<string, unknown>) {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/jwks`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test("oauth: RS256 JWT bearer token is validated and mapped to tenant/project scopes", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  jwk.kid = "test-k1";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const jwks = await withJwksServer(jwk);
  try {
    const verifier = new OAuthVerifier({
      issuer: "https://issuer.example",
      audience: "lumind-hosted",
      jwksUrl: jwks.url,
    });
    const token = signJwt({
      iss: "https://issuer.example",
      aud: "lumind-hosted",
      sub: "user_123",
      exp: Math.floor(Date.now() / 1000) + 300,
      lumind_tenant_id: "ten_1",
      lumind_project_id: "prj_1",
      lumind_agent_id: "agt_1",
      scope: "read write",
    }, privateKey, "test-k1");
    const v = await verifier.verify(token);
    assert.equal(v.subject, "user_123");
    assert.equal(v.tenantId, "ten_1");
    assert.equal(v.projectId, "prj_1");
    assert.equal(v.agentId, "agt_1");
    assert.deepEqual(v.scopes, ["read", "write"]);
  } finally {
    await jwks.close();
  }
});

test("oauth: hosted API accepts OAuth bearer token for /v1/pack and /mcp (no lm_ key)", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  jwk.kid = "test-k2";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const jwks = await withJwksServer(jwk);
  const dir = mkdtempSync(join(tmpdir(), "lumind-oauth-"));
  const store = new InMemoryHostedStore();
  const tenant = await store.createTenant("OAuth Co");
  const project = await store.createProject({ tenantId: tenant.id, name: "P" });
  const service = createHostedService({
    store,
    dataDir: join(dir, "data"),
    embedding: "hash",
    oauth: { issuer: "https://issuer.example", audience: "lumind-hosted", jwksUrl: jwks.url },
  });
  try {
    const token = signJwt({
      iss: "https://issuer.example",
      aud: "lumind-hosted",
      sub: "user_abc",
      exp: Math.floor(Date.now() / 1000) + 300,
      lumind_tenant_id: tenant.id,
      lumind_project_id: project.id,
      scope: "read write admin",
    }, privateKey, "test-k2");
    const headers = { authorization: `Bearer ${token}` };
    const mem = await service.handle({ method: "POST", path: "/v1/memories", headers, body: { content: "OAuth user prefers concise answers." } });
    assert.equal(mem.status, 201);
    const pack = await service.handle({ method: "POST", path: "/v1/pack", headers, body: { query: "concise answers", budgetTokens: 400 } });
    assert.equal(pack.status, 200);
    // remote MCP over OAuth
    const mcp = await service.handle({ method: "POST", path: "/mcp", headers, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    assert.equal(mcp.status, 200);
    const tools = (mcp.json as any).result?.tools?.length;
    assert.equal(tools, 16);
    // wrong audience rejected
    const bad = signJwt({ iss: "https://issuer.example", aud: "other", sub: "u", exp: Math.floor(Date.now() / 1000) + 300, lumind_tenant_id: tenant.id, lumind_project_id: project.id, scope: "read" }, privateKey, "test-k2");
    const denied = await service.handle({ method: "POST", path: "/v1/pack", headers: { authorization: `Bearer ${bad}` }, body: { query: "x", budgetTokens: 100 } });
    assert.equal(denied.status, 401);
  } finally {
    await service.close();
    await jwks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
