// JSON API for the web inspector. Pure request -> response handlers so the
// HTTP server stays thin and the handlers are testable with node:test.
//
// Every handler goes through the real SDK (packages/sdk). Nothing here fakes
// memory state: the UI renders exactly what the ledger and packer returned.

import {
  LumindError,
  diffManifests,
  scopeKey,
  scopeMatches,
  type LumindClient,
  type LumindErrorCode,
  type Memory,
  type MemoryKind,
  type MemorySource,
  type MemoryStatus,
  type Placement,
  type ReviewAction,
  type Scope,
} from "../../packages/sdk/src/index.ts";
import { AGENTS } from "./agents.ts";
import { isScenarioName, runScenario } from "./scenarios.ts";

export type ApiRequest = {
  method: string;
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  now?: () => string;
};

export type ApiResponse = { status: number; json: unknown };

export type Validity = "active" | "superseded" | "expired" | "flagged" | "forgotten";
export type MemorySummary = Memory & { validity: Validity; openReviews: number };

function json(status: number, value: unknown): ApiResponse {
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

// "userId=usr_42, orgId=acme" -> { userId: "usr_42", orgId: "acme" }
export function parseScopeText(text: string | null | undefined): Scope | undefined {
  if (!text) return undefined;
  const scope: Scope = {};
  for (const pair of text.split(",")) {
    const [rawKey, ...rest] = pair.split("=");
    const key = rawKey?.trim();
    const value = rest.join("=").trim();
    if (!key || !value) continue;
    if (["userId", "agentId", "sessionId", "orgId", "namespace"].includes(key)) {
      (scope as Record<string, string>)[key] = value;
    }
  }
  return Object.keys(scope).length > 0 ? scope : undefined;
}

function parseSource(value: unknown): MemorySource | undefined {
  const record = asRecord(value);
  const kind = optString(record.kind);
  if (!kind || !["chat", "document", "tool", "import"].includes(kind)) return undefined;
  const trust = record.trust === "trusted" || record.trust === "untrusted" ? record.trust : undefined;
  return { kind: kind as MemorySource["kind"], uri: optString(record.uri), trust };
}

function statusFor(code: LumindErrorCode): number {
  switch (code) {
    case "invalid_request":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "policy_denied":
    case "budget_exceeded":
    case "adapter_capability_missing":
      return 422;
    case "rate_limited":
      return 429;
    case "adapter_unavailable":
      return 503;
    default:
      return 500;
  }
}

// Presentation state derived from stored facts + open reviews.
export function validityOf(memory: Memory, openReviews: number, nowIso: string): Validity {
  if (memory.status === "forgotten") return "forgotten";
  if (memory.status === "superseded") return "superseded";
  if (memory.status === "quarantined") return "flagged";
  if (memory.expiredAt !== null && memory.expiredAt <= nowIso) return "expired";
  if (openReviews > 0 || memory.scores.contradiction > 0) return "flagged";
  return "active";
}

async function listMemories(lm: LumindClient, query: URLSearchParams, now: () => string): Promise<ApiResponse> {
  const status = (query.get("status") ?? "all") as MemoryStatus | "all";
  const q = (query.get("q") ?? "").trim().toLowerCase();
  const scope = parseScopeText(query.get("scope"));
  const memories = await lm.list({ status, scope, limit: 500 });
  const reviews = await lm.review({ status: "open", limit: 200 });

  const openByMemory = new Map<string, number>();
  for (const review of reviews) {
    for (const id of [review.memoryId, review.relatedId]) {
      if (id) openByMemory.set(id, (openByMemory.get(id) ?? 0) + 1);
    }
  }
  const nowIso = now();
  const summaries: MemorySummary[] = memories
    .map((m) => ({ ...m, validity: validityOf(m, openByMemory.get(m.id) ?? 0, nowIso), openReviews: openByMemory.get(m.id) ?? 0 }))
    .filter((m) => {
      if (!q) return true;
      const haystack = [m.content, m.kind, m.id, JSON.stringify(m.scope), m.source?.kind ?? "", m.source?.uri ?? ""];
      return haystack.some((s) => s.toLowerCase().includes(q));
    });
  return json(200, { memories: summaries, count: summaries.length, openReviews: reviews.length });
}

async function getMemory(lm: LumindClient, id: string, now: () => string): Promise<ApiResponse> {
  const report = await lm.inspect(id);
  const openReviews = report.reviews.filter((r) => r.status === "open").length;
  return json(200, { ...report, openReviews, validity: validityOf(report.memory, openReviews, now()) });
}

async function writeMemory(lm: LumindClient, body: unknown): Promise<ApiResponse> {
  const record = asRecord(body);
  const content = optString(record.content);
  if (!content) throw new LumindError("invalid_request", "content is required");
  const result = await lm.remember({
    content,
    kind: optString(record.kind) as MemoryKind | undefined,
    scope: parseScope(record.scope),
    source: parseSource(record.source),
    importance: typeof record.importance === "number" ? record.importance : undefined,
    metadata: record.metadata && typeof record.metadata === "object" ? (record.metadata as Record<string, unknown>) : undefined,
    validAt: optString(record.validAt),
    legalHold: record.legalHold === true,
  });
  return json(201, result);
}

async function forgetMemory(lm: LumindClient, id: string, body: unknown, query: URLSearchParams): Promise<ApiResponse> {
  const record = asRecord(body);
  const reason = optString(record.reason) ?? query.get("reason") ?? "user request";
  const mode = record.mode === "hard" ? "hard" : "soft";
  await lm.forget(id, { reason, mode });
  const report = await lm.inspect(id);
  return json(200, { ok: true, memory: report.memory });
}

async function runPack(lm: LumindClient, body: unknown): Promise<ApiResponse> {
  const record = asRecord(body);
  const query = optString(record.query);
  if (!query) throw new LumindError("invalid_request", "query is required");
  const budgetTokens = typeof record.budgetTokens === "number" ? record.budgetTokens : 1000;
  const packed = await lm.pack({
    query,
    budgetTokens,
    scope: parseScope(record.scope),
    placement: optString(record.placement) as Placement | undefined,
    suppressContradictions: record.suppressContradictions !== false,
  });
  return json(200, packed);
}

async function listLedger(lm: LumindClient, query: URLSearchParams): Promise<ApiResponse> {
  const raw = Number(query.get("limit") ?? 200);
  const limit = Number.isFinite(raw) ? raw : 200;
  const events = await lm.ledger({ limit });
  return json(200, { events, count: events.length });
}

type ScopeCounts = {
  total: number;
  active: number;
  flagged: number;
  superseded: number;
  expired: number;
  forgotten: number;
};

function countByValidity(list: Memory[], openByMemory: Map<string, number>, nowIso: string): ScopeCounts {
  const counts: ScopeCounts = { total: list.length, active: 0, flagged: 0, superseded: 0, expired: 0, forgotten: 0 };
  for (const m of list) counts[validityOf(m, openByMemory.get(m.id) ?? 0, nowIso)] += 1;
  return counts;
}

function lastActivity(list: Memory[]): string | null {
  return list.reduce<string | null>((acc, m) => (!acc || m.createdAt > acc ? m.createdAt : acc), null);
}

// Agent catalogue + live counts, grouped by scope. Powers the header switcher,
// the agents page and the overview.
async function listAgents(lm: LumindClient, now: () => string): Promise<ApiResponse> {
  const memories = await lm.list({ limit: 1000 });
  const reviews = await lm.review({ status: "open", limit: 500 });
  const nowIso = now();

  const openByMemory = new Map<string, number>();
  for (const review of reviews) {
    for (const id of [review.memoryId, review.relatedId]) {
      if (id) openByMemory.set(id, (openByMemory.get(id) ?? 0) + 1);
    }
  }
  const openFor = (ids: Set<string>): number =>
    new Set(
      reviews
        .filter((r) => ids.has(r.memoryId) || (r.relatedId !== null && ids.has(r.relatedId)))
        .map((r) => r.id),
    ).size;

  const agents = AGENTS.map((agent) => {
    const matching = memories.filter((m) => scopeMatches(m.scope, agent.scope));
    const ids = new Set(matching.map((m) => m.id));
    return {
      name: agent.name,
      title: agent.title,
      blurb: agent.blurb,
      description: agent.description,
      scope: agent.scope,
      scopeKey: scopeKey(agent.scope),
      counts: countByValidity(matching, openByMemory, nowIso),
      openReviews: openFor(ids),
      lastActivityAt: lastActivity(matching),
    };
  });

  const byScope = new Map<string, { scope: Scope; list: Memory[] }>();
  for (const m of memories) {
    const key = scopeKey(m.scope);
    const entry = byScope.get(key) ?? { scope: m.scope, list: [] };
    entry.list.push(m);
    byScope.set(key, entry);
  }
  const scopes = [...byScope.entries()]
    .map(([key, entry]) => {
      const ids = new Set(entry.list.map((m) => m.id));
      const agent = AGENTS.find((a) => scopeMatches(entry.scope, a.scope));
      return {
        scopeKey: key,
        scope: entry.scope,
        agent: agent?.name ?? null,
        counts: countByValidity(entry.list, openByMemory, nowIso),
        openReviews: openFor(ids),
        lastActivityAt: lastActivity(entry.list),
      };
    })
    .sort((a, b) => b.counts.total - a.counts.total || a.scopeKey.localeCompare(b.scopeKey));

  return json(200, {
    agents,
    scopes,
    totals: { memories: memories.length, openReviews: reviews.length, agents: AGENTS.length },
  });
}

async function getHealth(lm: LumindClient, query: URLSearchParams): Promise<ApiResponse> {
  const scope = parseScopeText(query.get("scope"));
  return json(200, {
    health: await lm.health(scope),
    embedding: lm.embeddingInfo(),
    tokenizer: lm.tokenizerInfo(),
    scope: scope ?? null,
  });
}

async function listManifestsApi(lm: LumindClient, query: URLSearchParams): Promise<ApiResponse> {
  const raw = Number(query.get("limit") ?? 50);
  const limit = Number.isFinite(raw) ? raw : 50;
  const manifests = await lm.listManifests({ limit });
  return json(200, { manifests, count: manifests.length });
}

async function getManifestApi(lm: LumindClient, id: string): Promise<ApiResponse> {
  const manifest = await lm.getManifest(id);
  if (!manifest) return json(404, { error: { code: "not_found", message: `manifest ${id} not found` } });
  return json(200, { manifest });
}

async function diffManifestsApi(lm: LumindClient, body: unknown): Promise<ApiResponse> {
  const record = asRecord(body);
  const aId = optString(record.a);
  const bId = optString(record.b);
  if (!aId || !bId) throw new LumindError("invalid_request", "a and b manifest requestIds are required");
  const a = await lm.getManifest(aId);
  if (!a) return json(404, { error: { code: "not_found", message: `manifest ${aId} not found` } });
  const b = await lm.getManifest(bId);
  if (!b) return json(404, { error: { code: "not_found", message: `manifest ${bId} not found` } });
  return json(200, { diff: diffManifests(a, b) });
}

async function getAuditBundleApi(lm: LumindClient, query: URLSearchParams): Promise<ApiResponse> {
  const scope = parseScopeText(query.get("scope"));
  const limitManifests = Number(query.get("limitManifests") ?? 50);
  const limitLedger = Number(query.get("limitLedger") ?? 500);
  const bundle = await lm.auditBundle({
    scope,
    limitManifests: Number.isFinite(limitManifests) ? limitManifests : 50,
    limitLedger: Number.isFinite(limitLedger) ? limitLedger : 500,
  });
  return json(200, bundle);
}

const REVIEW_ACTIONS: ReviewAction[] = ["keep", "forget", "supersede", "redact"];

async function resolveReview(lm: LumindClient, id: string, body: unknown): Promise<ApiResponse> {
  const record = asRecord(body);
  const action = optString(record.action) as ReviewAction | undefined;
  if (!action || !REVIEW_ACTIONS.includes(action)) {
    throw new LumindError("invalid_request", `action must be one of ${REVIEW_ACTIONS.join(", ")}`);
  }
  const reason = optString(record.reason);
  if (!reason) throw new LumindError("invalid_request", "reason is required to resolve a review");
  const memory = await lm.resolveReview(id, action, { reason });
  return json(200, { ok: true, reviewId: id, action, memory });
}

async function listReviews(lm: LumindClient, query: URLSearchParams): Promise<ApiResponse> {
  const status = query.get("status") === "resolved" ? "resolved" : "open";
  const raw = Number(query.get("limit") ?? 20);
  const limit = Number.isFinite(raw) ? raw : 20;
  const reviews = await lm.review({ status, limit });
  return json(200, { reviews, count: reviews.length, status });
}

export async function handleApi(lumind: LumindClient, req: ApiRequest): Promise<ApiResponse> {
  const query = req.query ?? new URLSearchParams();
  const now = req.now ?? (() => new Date().toISOString());
  const method = req.method.toUpperCase();
  const parts = req.path
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean)
    .map((p) => decodeURIComponent(p));

  try {
    if (parts[0] !== "api") return json(404, { error: { code: "not_found", message: `no route ${method} ${req.path}` } });
    const [, resource, id, action] = parts;

    if (resource === "memories" && !id) {
      if (method === "GET") return await listMemories(lumind, query, now);
      if (method === "POST") return await writeMemory(lumind, req.body);
    }
    if (resource === "memories" && id) {
      if (!action && method === "GET") return await getMemory(lumind, id, now);
      if (!action && method === "DELETE") return await forgetMemory(lumind, id, req.body, query);
      if (action === "forget" && method === "POST") return await forgetMemory(lumind, id, req.body, query);
    }
    if (resource === "pack" && !id && method === "POST") return await runPack(lumind, req.body);
    if (resource === "agents" && !id && method === "GET") return await listAgents(lumind, now);
    if (resource === "reviews" && !id && method === "GET") return await listReviews(lumind, query);
    if (resource === "reviews" && id && action === "resolve" && method === "POST") return await resolveReview(lumind, id, req.body);
    if (resource === "health" && !id && method === "GET") return await getHealth(lumind, query);
    if (resource === "manifests" && !id && method === "GET") return await listManifestsApi(lumind, query);
    if (resource === "manifests" && id === "diff" && method === "POST") return await diffManifestsApi(lumind, req.body);
    if (resource === "manifests" && id && !action && method === "GET") return await getManifestApi(lumind, id);
    if (resource === "audit" && !id && method === "GET") return await getAuditBundleApi(lumind, query);
    if (resource === "scenarios" && id && !action && method === "POST") {
      if (!isScenarioName(id)) return json(404, { error: { code: "not_found", message: `unknown scenario ${id}` } });
      return json(200, await runScenario(lumind, id));
    }
    if (resource === "ledger" && !id && method === "GET") return await listLedger(lumind, query);

    return json(404, { error: { code: "not_found", message: `no route ${method} ${req.path}` } });
  } catch (err) {
    if (err instanceof LumindError) {
      return json(statusFor(err.code), { error: { code: err.code, message: err.message, retryable: err.retryable } });
    }
    return json(500, { error: { code: "internal", message: err instanceof Error ? err.message : String(err) } });
  }
}
