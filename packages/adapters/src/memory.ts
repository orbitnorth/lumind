// Adapter contract (SAAS-PLAN.md section 6). The ledger is the source of truth;
// an adapter is a replaceable projection. Every adapter implements the same
// contract so a store can be swapped without touching the SDK.

import type { Memory, MemoryKind, Scope } from "../../core/src/types.ts";
import { cosine, embed } from "../../core/src/text.ts";

export type AdapterCapabilities = {
  temporalValidity: boolean;
  metadataFilters: boolean;
  transactions: boolean;
};

export type AdapterFilters = {
  scope?: Scope;
  kinds?: MemoryKind[];
};

export type AdapterHit = { memoryId: string; score: number };

export type Adapter = {
  write(memory: Memory): Promise<string>;
  search(query: string, filters: AdapterFilters, k: number): Promise<AdapterHit[]>;
  get(id: string): Promise<Memory | null>;
  update(id: string, patch: Partial<Memory>): Promise<void>;
  delete(id: string): Promise<void>;
  export(): AsyncIterable<Memory>;
  capabilities: AdapterCapabilities;
};

export function scopeAllows(memoryScope: Scope, filter?: Scope): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(
    ([key, value]) => value === undefined || (memoryScope as Record<string, unknown>)[key] === value,
  );
}

// Reference in-memory adapter: stores memories and searches by hash-embedding
// cosine. Deliberately simple - it exists to prove the contract, not to be a
// vector database.
export type InMemoryAdapter = Adapter & { entries: Map<string, Memory> };

export function createInMemoryAdapter(): InMemoryAdapter {
  const entries = new Map<string, Memory>();
  const adapter: InMemoryAdapter = {
    entries,
    capabilities: { temporalValidity: true, metadataFilters: true, transactions: false },
    async write(memory) {
      entries.set(memory.id, memory);
      return memory.id;
    },
    async search(query, filters, k) {
      const qv = embed(query);
      const hits: AdapterHit[] = [];
      for (const memory of entries.values()) {
        if (memory.status !== "active") continue;
        if (filters.kinds && !filters.kinds.includes(memory.kind)) continue;
        if (!scopeAllows(memory.scope, filters.scope)) continue;
        hits.push({ memoryId: memory.id, score: cosine(qv, embed(memory.content)) });
      }
      hits.sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId));
      return hits.slice(0, k);
    },
    async get(id) {
      return entries.get(id) ?? null;
    },
    async update(id, patch) {
      const existing = entries.get(id);
      if (existing) entries.set(id, { ...existing, ...patch });
    },
    async delete(id) {
      entries.delete(id);
    },
    async *export() {
      for (const memory of entries.values()) yield memory;
    },
  };
  return adapter;
}
