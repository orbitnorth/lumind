// API-key generation, hashing, caching and scope checks for the hosted tier.
//
// Keys look like `lm_live_<48 hex chars>`. Only the SHA-256 hash is stored.
// Validation is cached in memory (short TTL) so hot paths do not hit the
// store per request; revocation evicts from the cache immediately.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { LumindError } from "../../../packages/core/src/errors.ts";
import type { ApiKeyRecord, ApiKeyScope, HostedStore } from "./store.ts";

export const KEY_PREFIX = "lm_live_";

export function hashApiKey(plainKey: string): string {
  return createHash("sha256").update(plainKey, "utf8").digest("hex");
}

export function generateApiKey(): { plainKey: string; prefix: string; keyHash: string } {
  const plainKey = `${KEY_PREFIX}${randomBytes(24).toString("hex")}`;
  return { plainKey, prefix: plainKey.slice(0, KEY_PREFIX.length + 8), keyHash: hashApiKey(plainKey) };
}

/** read < write < admin */
const SCOPE_RANK: Record<ApiKeyScope, number> = { read: 0, write: 1, admin: 2 };

export function hasScope(record: ApiKeyRecord, required: ApiKeyScope): boolean {
  const need = SCOPE_RANK[required];
  return record.scopes.some((s) => SCOPE_RANK[s] >= need);
}

export type AuthPrincipal = {
  tenantId: string;
  projectId: string;
  agentId: string | null;
  apiKeyId: string;
  scopes: ApiKeyScope[];
  /** Present for API-key auth; absent for OAuth bearer tokens. */
  record?: ApiKeyRecord;
  /** "api_key" (default) or "oauth". */
  source?: "api_key" | "oauth";
  subject?: string;
};

export class ApiKeyCache {
  private entries = new Map<string, { record: ApiKeyRecord; expiresAtMs: number }>();
  private readonly ttlMs: number;
  constructor(ttlMs = 30_000) {
    this.ttlMs = ttlMs;
  }

  get(keyHash: string, nowMs: number): ApiKeyRecord | null {
    const hit = this.entries.get(keyHash);
    if (!hit) return null;
    if (hit.expiresAtMs <= nowMs) {
      this.entries.delete(keyHash);
      return null;
    }
    return hit.record;
  }

  set(record: ApiKeyRecord, nowMs: number): void {
    this.entries.set(record.keyHash, { record, expiresAtMs: nowMs + this.ttlMs });
  }

  evict(keyHash: string): void {
    this.entries.delete(keyHash);
  }
}

function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function extractApiKey(headers: Record<string, string | string[] | undefined>): string | null {
  const get = (name: string): string | undefined => {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
  };
  const auth = get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const apiKey = get("x-api-key");
  return apiKey?.trim() ? apiKey.trim() : null;
}

/**
 * Resolve a plaintext API key to a principal. Throws LumindError
 * (`unauthorized` / `forbidden`) on missing, unknown, expired or revoked keys.
 */
export async function authenticate(
  store: HostedStore,
  cache: ApiKeyCache,
  plainKey: string | null,
  opts: { now?: () => string; touch?: boolean } = {},
): Promise<AuthPrincipal> {
  if (!plainKey) {
    throw new LumindError("unauthorized", "missing API key (Authorization: Bearer lm_live_… or x-api-key)");
  }
  const keyHash = hashApiKey(plainKey);
  const nowIso = opts.now?.() ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  let record = cache.get(keyHash, nowMs);
  if (!record) {
    const found = await store.getApiKeyByHash(keyHash);
    if (!found || !hashesEqual(found.keyHash, keyHash)) {
      throw new LumindError("unauthorized", "unknown API key");
    }
    record = found;
    cache.set(record, nowMs);
  }
  if (record.revokedAt) {
    cache.evict(keyHash);
    throw new LumindError("unauthorized", "API key has been revoked");
  }
  if (record.expiresAt && Date.parse(record.expiresAt) <= nowMs) {
    throw new LumindError("unauthorized", "API key has expired");
  }
  if (opts.touch !== false) {
    await store.touchApiKey(record.tenantId, record.id, nowIso).catch(() => undefined);
  }
  return {
    tenantId: record.tenantId,
    projectId: record.projectId,
    agentId: record.agentId,
    apiKeyId: record.id,
    scopes: record.scopes,
    record,
  };
}

export function hasScopeList(scopes: ApiKeyScope[], required: ApiKeyScope): boolean {
  const need = SCOPE_RANK[required];
  return scopes.some((s) => SCOPE_RANK[s] >= need);
}

export function requireScope(principal: AuthPrincipal, required: ApiKeyScope): void {
  if (!hasScopeList(principal.scopes, required)) {
    throw new LumindError("forbidden", `requires the "${required}" scope`, {
      details: { required, scopes: principal.scopes, source: principal.source ?? "api_key" },
    });
  }
}

/** Constant-time compare for shared-secret style tokens (admin bootstrap). */
export function secretEquals(a: string, b: string): boolean {
  return hashesEqual(a, b);
}
