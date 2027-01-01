// Hosted REST + remote MCP handler (pure request -> response, like the
// inspector API, so it is testable without sockets).
//
// Data plane: one LumindClient (SQLite ledger file) per project, cached in
// memory. Read/review/manifest/audit routes delegate to the existing
// inspector handlers (`apps/inspector/api.ts`) and MCP delegates to the
// existing MCP tool dispatch (`packages/mcp/src/tools.ts`) — the hosted
// layer adds tenancy, API-key auth, agent attribution, quotas and metering
// around that existing logic rather than reimplementing it.
//
// Control plane (tenants/projects/agents/keys/usage) lives in the store
// (Postgres with RLS in production, in-memory for tests/dev).

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createLumind, LumindError, type LumindClient, type Scope } from "../../../packages/sdk/src/index.ts";
import { handleApi, parseScopeText } from "../../inspector/api.ts";
import { TOOL_DEFS, callTool } from "../../../packages/mcp/src/tools.ts";
import {
  ApiKeyCache,
  authenticate,
  extractApiKey,
  generateApiKey,
  requireScope,
  secretEquals,
  type AuthPrincipal,
} from "./auth.ts";
import type { MeterForwarder } from "./billing.ts";
import { OAuthVerifier, oauthConfigFromEnv, type OAuthConfig } from "./oauth.ts";
import {
  effectiveQuotas,
  PLAN_QUOTAS,
  type ApiKeyScope,
  type HostedStore,
  type PlanId,
  type Project,
} from "./store.ts";

export type HostedRequest = {
  method: string;
  path: string;
  query?: URLSearchParams;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
};

export type HostedResponse = { status: number; json: unknown };

export type HostedDeps = {
  store: HostedStore;
  dataDir: string;
  /** Embedding choice for per-project clients. Default: env LUMIND_EMBEDDING or "auto". Tests pass "hash". */
  embedding?: "auto" | "hash" | "local";
  /** When set, provisioning endpoints require this bearer token. Unset = open (local dev only). */
  adminToken?: string;
  /** Optional billing meter forwarder (e.g. Stripe). Metering works without it. */
  billing?: MeterForwarder;
  /** OAuth 2.1 resource-server config (JWT bearer tokens). When unset, only API keys are accepted. */
  oauth?: OAuthConfig | null;
  now?: () => string;
};

const VERSION = "1.0.0";

function json(status: number, value: unknown): HostedResponse {
  return { status, json: value };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function optString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseScope(value: unknown): Scope | undefined {
  const record = asRecord(value);
  const scope: Scope = {};
  for (const key of ["userId", "agentId", "sessionId", "orgId", "namespace"] as const) {
    const v = record[key];
    if (typeof v === "string" && v.length > 0) scope[key] = v;
  }
  return Object.keys(scope).length > 0 ? scope : undefined;
}

function statusFor(code: string): number {
  switch (code) {
    case "invalid_request": return 400;
    case "unauthorized": return 401;
    case "forbidden": return 403;
    case "not_found": return 404;
    case "conflict": return 409;
    case "rate_limited": return 429;
    case "policy_denied": case "budget_exceeded": case "adapter_capability_missing": return 422;
    case "adapter_unavailable": return 503;
    default: return 500;
  }
}

function monthStartIso(nowIso: string): string {
  return `${nowIso.slice(0, 7)}-01T00:00:00.000Z`;
}

const MCP_WRITE_TOOLS = new Set(["memory_remember"]);
const MCP_ADMIN_TOOLS = new Set(["memory_forget", "memory_review_resolve"]);

export function createHostedService(deps: HostedDeps) {
  const store = deps.store;
  const cache = new ApiKeyCache();
  const clients = new Map<string, LumindClient>();
  const now = deps.now ?? (() => new Date().toISOString());
  const oauthCfg = deps.oauth === undefined ? oauthConfigFromEnv() : deps.oauth;
  const oauthVerifier = oauthCfg ? new OAuthVerifier(oauthCfg) : null;

  function getClient(project: Project): LumindClient {
    let lm = clients.get(project.id);
    if (!lm) {
      mkdirSync(deps.dataDir, { recursive: true });
      lm = createLumind({
        dbPath: join(deps.dataDir, `${project.id}.db`),
        embedding: deps.embedding ?? ((process.env.LUMIND_EMBEDDING as "auto" | "hash" | "local" | undefined) ?? "auto"),
      });
      clients.set(project.id, lm);
    }
    return lm;
  }

  function closeProjectClient(projectId: string): void {
    const lm = clients.get(projectId);
    if (lm) {
      try { lm.close(); } catch { /* already closed */ }
      clients.delete(projectId);
    }
  }

  function requireAdminToken(req: HostedRequest): void {
    if (!deps.adminToken) return; // local-dev mode: provisioning open, server logs a warning
    const presented = extractApiKey(req.headers ?? {}) ?? "";
    if (!secretEquals(presented, deps.adminToken)) {
      throw new LumindError("unauthorized", "admin token required for provisioning");
    }
  }

  async function principal(req: HostedRequest, required: ApiKeyScope, projectId?: string): Promise<AuthPrincipal> {
    const token = extractApiKey(req.headers ?? {});
    let p: AuthPrincipal;
    if (token && !token.startsWith("lm_") && oauthVerifier) {
      // OAuth 2.1 bearer token (JWT) — resource-server validation.
      let v;
      try {
        v = await oauthVerifier.verify(token);
      } catch (err) {
        throw new LumindError("unauthorized", `invalid OAuth bearer token: ${err instanceof Error ? err.message : String(err)}`);
      }
      p = {
        tenantId: v.tenantId,
        projectId: v.projectId,
        agentId: v.agentId,
        apiKeyId: `oauth:${v.subject}`,
        scopes: v.scopes,
        source: "oauth",
        subject: v.subject,
      };
    } else {
      p = await authenticate(store, cache, token, { now });
      p.source = "api_key";
    }
    requireScope(p, required);
    if (projectId && p.projectId !== projectId) {
      throw new LumindError("forbidden", "credential is not scoped to this project");
    }
    // Ensure the project exists and belongs to the tenant (covers OAuth claims).
    const proj = await store.getProject(p.tenantId, p.projectId);
    if (!proj || proj.erasedAt) throw new LumindError("not_found", "project not found (or erased)");
    return p;
  }

  async function projectFor(p: AuthPrincipal): Promise<Project> {
    const project = await store.getProject(p.tenantId, p.projectId);
    if (!project || project.erasedAt) {
      throw new LumindError("not_found", "project not found (or erased)");
    }
    return project;
  }

  function forcedScope(p: AuthPrincipal, bodyScope: Scope | undefined): Scope {
    return { ...(bodyScope ?? {}), ...(p.agentId ? { agentId: p.agentId } : {}) };
  }

  async function totals(p: AuthPrincipal) {
    return store.usageTotals(p.tenantId, p.projectId, monthStartIso(now()));
  }

  async function checkQuota(project: Project, p: AuthPrincipal): Promise<void> {
    if (!project.hardCap) return;
    const quotas = effectiveQuotas(project);
    const used = await totals(p);
    if (quotas.writes !== null && used.writes >= quotas.writes) {
      throw new LumindError("budget_exceeded", `monthly write quota reached (${used.writes}/${quotas.writes})`, { details: { quotas } });
    }
    if (quotas.packedTokens !== null && used.packedTokens >= quotas.packedTokens) {
      throw new LumindError("budget_exceeded", `monthly packed-token quota reached (${used.packedTokens}/${quotas.packedTokens})`, { details: { quotas } });
    }
  }

  async function meter(p: AuthPrincipal, kind: "write" | "pack", amounts: { writes?: number; packedTokens?: number }, idempotencyKey: string | null): Promise<void> {
    try {
      const recorded = await store.recordUsage({
        tenantId: p.tenantId,
        projectId: p.projectId,
        apiKeyId: p.apiKeyId,
        agentId: p.agentId,
        kind,
        writes: amounts.writes ?? 0,
        packedTokens: amounts.packedTokens ?? 0,
        idempotencyKey,
        atIso: now(),
      });
      if (!recorded.deduped && deps.billing) {
        const tenant = await store.getTenant(p.tenantId);
        if (tenant?.stripeCustomerId) {
          await deps.billing.forward(recorded.event, tenant.stripeCustomerId);
        }
      }
    } catch {
      // Metering must never fail a user request; gaps surface in reconciliation.
    }
  }

  function headerValue(req: HostedRequest, name: string): string | undefined {
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
  }

  function idempotencyKeyFor(req: HostedRequest, body: Record<string, unknown>): string | null {
    return headerValue(req, "idempotency-key") ?? optString(body.idempotencyKey) ?? null;
  }

  async function delegate(p: AuthPrincipal, project: Project, method: string, apiPath: string, query: URLSearchParams, body?: unknown): Promise<HostedResponse> {
    const lm = getClient(project);
    const q = new URLSearchParams(query);
    if (p.agentId) {
      const parsed = parseScopeText(q.get("scope")) ?? {};
      const merged = { ...parsed, agentId: p.agentId };
      q.set("scope", Object.entries(merged).map(([k, v]) => `${k}=${v}`).join(", "));
    }
    return handleApi(lm, { method, path: apiPath, query: q, body, now });
  }

  async function handleMcp(req: HostedRequest, body: unknown): Promise<HostedResponse> {
    const messages = Array.isArray(body) ? body : [body as Record<string, unknown>];
    const first = messages[0] as Record<string, unknown> | undefined;
    const isNotification = !first || first.id === undefined;
    const rpcId = (first?.id as string | number | undefined) ?? null;
    const method = typeof first?.method === "string" ? first.method : "";
    const ok = (result: unknown) => json(200, { jsonrpc: "2.0", id: rpcId, result });
    const fail = (code: number, message: string) => json(200, { jsonrpc: "2.0", id: rpcId, error: { code, message } });

    if (method === "ping") return ok({});
    if (method === "initialize") {
      const requested = (first?.params as Record<string, unknown> | undefined)?.protocolVersion;
      return ok({
        protocolVersion: typeof requested === "string" ? requested : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "lumind-hosted-mcp", version: VERSION },
      });
    }
    if (method.startsWith("notifications/")) return json(202, {});

    try {
      const p = await principal(req, "read");
      if (method === "tools/list") return ok({ tools: TOOL_DEFS });
      if (method !== "tools/call") return fail(-32601, `method not found: ${method}`);
      const params = asRecord(first?.params);
      const toolName = optString(params.name);
      if (!toolName) return fail(-32602, "tools/call requires a tool name");
      const required: ApiKeyScope = MCP_ADMIN_TOOLS.has(toolName) ? "admin" : MCP_WRITE_TOOLS.has(toolName) ? "write" : "read";
      requireScope(p, required);
      const project = await projectFor(p);
      const args = { ...(params.arguments as Record<string, unknown> | undefined ?? {}) };
      if (p.agentId) {
        args.scope = { ...(asRecord(args.scope)), agentId: p.agentId };
      }
      if (MCP_WRITE_TOOLS.has(toolName)) await checkQuota(project, p);
      const lm = getClient(project);
      const result = await callTool(lm, toolName, args as never);
      if (!result.isError) {
        if (MCP_WRITE_TOOLS.has(toolName)) {
          await meter(p, "write", { writes: 1 }, `mcp:${p.apiKeyId}:${rpcId ?? randomRequestId()}`);
        } else if (toolName === "memory_pack") {
          const used = /used=(\d+)/.exec(result.text)?.[1];
          await meter(p, "pack", { packedTokens: used ? Number(used) : 0 }, `mcp:${p.apiKeyId}:${rpcId ?? randomRequestId()}`);
        }
      }
      return ok({ content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) });
    } catch (err) {
      if (err instanceof LumindError) {
        if (err.code === "unauthorized") return fail(-32001, err.message);
        if (err.code === "forbidden") return fail(-32003, err.message);
        return fail(-32000, err.message);
      }
      return fail(-32603, err instanceof Error ? err.message : String(err));
    } finally {
      void isNotification;
    }
  }

  async function handle(req: HostedRequest): Promise<HostedResponse> {
    const query = req.query ?? new URLSearchParams();
    const method = req.method.toUpperCase();
    const parts = req.path.replace(/\/+$/, "").split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    const body = asRecord(req.body);

    try {
      if (parts.length === 1 && parts[0] === "healthz" && method === "GET") {
        return json(200, { ok: true, service: "lumind-hosted", version: VERSION });
      }
      if (parts.length === 1 && parts[0] === "status" && method === "GET") {
        return json(200, { status: "operational", service: "lumind-hosted", version: VERSION, plans: Object.keys(PLAN_QUOTAS) });
      }
      if (parts[0] === "mcp" && method === "POST") {
        return await handleMcp(req, req.body);
      }

      // ---- provisioning (admin token when configured) ----
      if (parts[0] === "v1" && parts[1] === "tenants" && !parts[2] && method === "POST") {
        requireAdminToken(req);
        const name = optString(body.name);
        if (!name) throw new LumindError("invalid_request", "name is required");
        return json(201, { tenant: await store.createTenant(name) });
      }
      if (parts[0] === "v1" && parts[1] === "projects" && !parts[2] && method === "POST") {
        requireAdminToken(req);
        const tenantId = optString(body.tenantId);
        const name = optString(body.name);
        if (!tenantId || !name) throw new LumindError("invalid_request", "tenantId and name are required");
        const plan = (optString(body.plan) as PlanId | undefined) ?? "free";
        if (!["free", "team", "business", "enterprise"].includes(plan)) {
          throw new LumindError("invalid_request", `unknown plan: ${plan}`);
        }
        return json(201, {
          project: await store.createProject({
            tenantId, name, plan,
            writesQuota: typeof body.writesQuota === "number" ? body.writesQuota : undefined,
            packedTokensQuota: typeof body.packedTokensQuota === "number" ? body.packedTokensQuota : undefined,
            hardCap: body.hardCap !== false,
          }),
        });
      }
      if (parts[0] === "v1" && parts[1] === "agents" && !parts[2] && method === "POST") {
        requireAdminToken(req);
        const tenantId = optString(body.tenantId);
        const projectId = optString(body.projectId);
        const name = optString(body.name);
        if (!tenantId || !projectId || !name) throw new LumindError("invalid_request", "tenantId, projectId and name are required");
        return json(201, { agent: await store.createAgent({ tenantId, projectId, name }) });
      }
      if (parts[0] === "v1" && parts[1] === "keys" && !parts[2] && method === "POST") {
        requireAdminToken(req);
        const tenantId = optString(body.tenantId);
        const projectId = optString(body.projectId);
        const name = optString(body.name) ?? "key";
        if (!tenantId || !projectId) throw new LumindError("invalid_request", "tenantId and projectId are required");
        const scopes = (Array.isArray(body.scopes) ? body.scopes.filter((s) => ["read", "write", "admin"].includes(s as string)) : ["read"]) as ApiKeyScope[];
        const { plainKey, prefix, keyHash } = generateApiKey();
        const record = await store.createApiKey({
          tenantId, projectId, agentId: optString(body.agentId) ?? null,
          name, prefix, keyHash, scopes: scopes.length > 0 ? scopes : ["read"],
          expiresAt: optString(body.expiresAt) ?? null,
        });
        const { keyHash: _omit, ...safeRecord } = record;
        return json(201, { apiKey: safeRecord, plainKey });
      }
      if (parts[0] === "v1" && parts[1] === "keys" && parts[2] && method === "DELETE") {
        requireAdminToken(req);
        const tenantId = optString(body.tenantId) ?? query.get("tenantId") ?? undefined;
        if (!tenantId) throw new LumindError("invalid_request", "tenantId is required");
        const record = await store.getApiKeyById(tenantId, parts[2]);
        const revoked = await store.revokeApiKey(tenantId, parts[2], now());
        if (record) cache.evict(record.keyHash);
        return json(200, { revoked });
      }

      // ---- project erasure (admin API key for the project, or admin token) ----
      if (parts[0] === "v1" && parts[1] === "projects" && parts[2] && parts[3] === "erasure" && method === "POST") {
        const projectId = parts[2];
        let tenantId = optString(body.tenantId);
        if (deps.adminToken && secretEquals(extractApiKey(req.headers ?? {}) ?? "", deps.adminToken)) {
          if (!tenantId) throw new LumindError("invalid_request", "tenantId is required");
        } else {
          const p = await principal(req, "admin", projectId);
          tenantId = p.tenantId;
        }
        const project = await store.getProject(tenantId!, projectId);
        if (!project) throw new LumindError("not_found", "project not found");
        closeProjectClient(projectId);
        for (const suffix of ["", "-wal", "-shm"]) {
          try { rmSync(join(deps.dataDir, `${projectId}.db${suffix}`), { force: true }); } catch { /* best effort */ }
        }
        await store.markProjectErased(tenantId!, projectId, now());
        return json(200, { erased: true, projectId, at: now() });
      }

      // ---- data plane (API key auth) ----
      if (parts[0] === "v1") {
        const resource = parts[1];
        const resourceId = parts[2];
        const sub = parts[3];

        if (resource === "memories" && !resourceId && method === "POST") {
          const p = await principal(req, "write");
          const project = await projectFor(p);
          const content = optString(body.content);
          if (!content) throw new LumindError("invalid_request", "content is required");
          await checkQuota(project, p);
          const lm = getClient(project);
          const result = await lm.remember({
            content,
            kind: body.kind as never,
            scope: forcedScope(p, parseScope(body.scope)),
            source: body.source as never,
            importance: typeof body.importance === "number" ? body.importance : undefined,
            metadata: { ...(asRecord(body.metadata)), hosted: { apiKeyId: p.apiKeyId, agentId: p.agentId } },
            validAt: optString(body.validAt),
            legalHold: body.legalHold === true,
          });
          await meter(p, "write", { writes: 1 }, idempotencyKeyFor(req, body));
          // Mirror into PG ledger tables (durable control-plane copy; RLS-scoped).
          try {
            const mem = await lm.inspect(result.memory.id);
            if (mem.memory) await store.putLedgerMemory(p.tenantId, p.projectId, mem.memory);
            await store.appendLedgerEvent({ tenantId: p.tenantId, projectId: p.projectId, entity: "memory", entityId: result.memory.id, event: result.duplicateOf ? "memory.deduped" : "memory.remembered", payload: { duplicateOf: result.duplicateOf, actor: p.apiKeyId }, actor: p.apiKeyId, atIso: now() });
          } catch { /* mirror is best-effort; source of truth remains the Lumind ledger */ }
          return json(201, result);
        }

        if (resource === "pack" && method === "POST") {
          const p = await principal(req, "read");
          const project = await projectFor(p);
          const queryText = optString(body.query);
          if (!queryText) throw new LumindError("invalid_request", "query is required");
          await checkQuota(project, p);
          const lm = getClient(project);
          const packed = await lm.pack({
            query: queryText,
            budgetTokens: typeof body.budgetTokens === "number" ? body.budgetTokens : 2000,
            scope: forcedScope(p, parseScope(body.scope)),
            placement: body.placement as never,
          });
          await meter(p, "pack", { packedTokens: packed.tokens }, idempotencyKeyFor(req, body));
          try {
            await store.putLedgerRetrieval({
              tenantId: p.tenantId, projectId: p.projectId, requestId: packed.manifest.requestId,
              queryHash: packed.manifest.query, budgetTokens: packed.manifest.budget,
              usedTokens: packed.manifest.used, manifest: packed.manifest, at: now(),
            });
            await store.appendLedgerEvent({ tenantId: p.tenantId, projectId: p.projectId, entity: "retrieval", entityId: packed.manifest.requestId, event: "memory.packed", payload: { usedTokens: packed.tokens }, actor: p.apiKeyId, atIso: now() });
          } catch { /* best-effort mirror */ }
          return json(200, packed);
        }

        if (resource === "usage" && method === "GET") {
          const p = await principal(req, "read");
          const project = await projectFor(p);
          const quotas = effectiveQuotas(project);
          const used = await totals(p);
          const warnings: string[] = [];
          const pct = (usedN: number, quota: number | null) => (quota === null || quota === 0 ? 0 : Math.round((usedN / quota) * 1000) / 10);
          if (quotas.writes !== null && used.writes >= quotas.writes * 0.8) warnings.push(`writes quota at ${pct(used.writes, quotas.writes)}%`);
          if (quotas.packedTokens !== null && used.packedTokens >= quotas.packedTokens * 0.8) warnings.push(`packed-token quota at ${pct(used.packedTokens, quotas.packedTokens)}%`);
          return json(200, { projectId: project.id, plan: project.plan, periodStart: monthStartIso(now()), used, quotas, warnings });
        }

        if (resource === "agents" && method === "GET") {
          const p = await principal(req, "read");
          await projectFor(p);
          return json(200, { agents: await store.listAgents(p.tenantId, p.projectId) });
        }

        if (resource === "health" && method === "GET") {
          const p = await principal(req, "read");
          const project = await projectFor(p);
          const lm = getClient(project);
          return json(200, { health: lm.health(), projectId: project.id, tenantId: p.tenantId, plan: project.plan });
        }

        if (resource === "memories" && resourceId && method === "DELETE") {
          const p = await principal(req, "admin");
          const project = await projectFor(p);
          const lm = getClient(project);
          const reason = optString(body.reason) ?? query.get("reason") ?? "hosted api forget";
          await lm.forget(resourceId, { reason, mode: body.mode === "hard" ? "hard" : "soft" });
          const report = await lm.inspect(resourceId);
          try {
            if (report.memory) await store.putLedgerMemory(p.tenantId, p.projectId, report.memory);
            await store.appendLedgerEvent({ tenantId: p.tenantId, projectId: p.projectId, entity: "memory", entityId: resourceId, event: "memory.forgotten", payload: { reason }, actor: p.apiKeyId, atIso: now() });
          } catch { /* best-effort mirror */ }
          return json(200, { ok: true, memory: report.memory });
        }

        if (resource === "reviews" && resourceId && sub === "resolve" && method === "POST") {
          const p = await principal(req, "admin");
          const project = await projectFor(p);
          return delegate(p, project, method, `/api/reviews/${resourceId}/resolve`, query, req.body);
        }

        const readRoutes: Array<[string, string]> = [
          ["memories", "GET"],
          ["reviews", "GET"],
          ["manifests", "GET"],
          ["audit", "GET"],
          ["ledger", "GET"],
        ];
        const isReadRoute = readRoutes.some(([r, m]) => r === resource && m === method)
          || (resource === "memories" && resourceId && method === "GET" && !sub)
          || (resource === "manifests" && resourceId && method === "GET" && !sub)
          || (resource === "manifests" && resourceId === "diff" && method === "POST");
        if (isReadRoute) {
          const p = await principal(req, "read");
          const project = await projectFor(p);
          const apiPath = `/api/${[resource, resourceId, sub].filter(Boolean).join("/")}`;
          return delegate(p, project, method, apiPath, query, req.body);
        }
      }

      return json(404, { error: { code: "not_found", message: `no route ${method} ${req.path}` } });
    } catch (err) {
      if (err instanceof LumindError) {
        return json(statusFor(err.code), { error: { code: err.code, message: err.message, retryable: err.retryable } });
      }
      return json(500, { error: { code: "internal", message: err instanceof Error ? err.message : String(err) } });
    }
  }

  async function close(): Promise<void> {
    for (const lm of clients.values()) {
      try { lm.close(); } catch { /* ignore */ }
    }
    clients.clear();
  }

  return { handle, close };
}

export type HostedService = ReturnType<typeof createHostedService>;

export function randomRequestId(): string {
  return `req_${randomBytes(6).toString("hex")}`;
}
