// Stable ids, content hashes and scope matching.
//
// Content hashes make writes idempotent (same content + scope => same hash).
// Ids are derived from the hash, scope and creation time plus a collision
// counter, so they are deterministic for a given database state.

import { createHash } from "node:crypto";
import type { Scope } from "./types.ts";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function contentHash(content: string): string {
  return sha256(content.trim().replace(/\s+/g, " "));
}

export function shortHash(text: string, length = 12): string {
  return sha256(text).slice(0, length);
}

export function memoryId(hash: string, scope: Scope, createdAt: string, collision: number): string {
  return `mem_${shortHash(`${hash}|${scopeKey(scope)}|${createdAt}|${collision}`)}`;
}

export function reviewId(rowid: number | bigint): string {
  return `rev_${rowid}`;
}

export function requestId(seed: string): string {
  return `req_${shortHash(seed, 10)}`;
}

export function scopeKey(scope: Scope): string {
  const entries = Object.entries(scope)
    .filter(([, v]) => v !== undefined && v !== "")
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "default";
  return entries.map(([k, v]) => `${k}=${String(v)}`).join(";");
}

// A request scope matches a memory scope when every requested key is equal.
// { userId } matches a memory stored under { userId, sessionId }.
export function scopeMatches(memoryScope: Scope, requestScope?: Scope): boolean {
  if (!requestScope) return true;
  for (const [k, v] of Object.entries(requestScope)) {
    if (v === undefined || v === "") continue;
    if ((memoryScope as Record<string, unknown>)[k] !== v) return false;
  }
  return true;
}
