// Adapter contract (SAAS-PLAN.md section 6). The ledger is the source of truth;
// an adapter is a replaceable projection. Every adapter implements the same
// contract so a store can be swapped without touching the SDK.

import { LumindError } from "../../core/src/errors.ts";
import type { Memory, MemoryKind, Scope } from "../../core/src/types.ts";
import { cosine, embed } from "../../core/src/text.ts";

export type AdapterCapabilities = {
  temporalValidity: boolean;
  metadataFilters: boolean;
  transactions: boolean;
  /** True when search() ranks by vector similarity (embedder or stand-in). */
  vectorSearch: boolean;
  /** True when export() streams every stored memory. */
  export: boolean;
};

export type AdapterCapability = keyof AdapterCapabilities;

/**
 * An embedder an adapter may use instead of the labelled hashed n-gram
 * stand-in. Pass the SDK's configured provider so the adapter never silently
 * searches in a different vector space than the ledger.
 */
export type AdapterEmbedder = (texts: string[]) => Promise<Float64Array[]> | Float64Array[];

/** Throw `adapter_capability_missing` when an adapter lacks a capability. */
export function assertAdapterCapability(adapter: Adapter, capability: AdapterCapability, action: string): void {
  if (!adapter.capabilities[capability]) {
    throw new LumindError("adapter_capability_missing", `adapter cannot ${action}: capability "${capability}" is not supported`, {
      details: { capability, action },
    });
  }
}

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

// Reference in-memory adapter: stores memories and searches by cosine over
// the configured embedder, or the labelled hashed n-gram stand-in when none
// is supplied. Deliberately simple - it exists to prove the contract, not to
// be a vector database.
export type InMemoryAdapter = Adapter & { entries: Map<string, Memory> };

export type InMemoryAdapterOptions = { embed?: AdapterEmbedder };

export function createInMemoryAdapter(opts: InMemoryAdapterOptions = {}): InMemoryAdapter {
  const entries = new Map<string, Memory>();
  const vectors = new Map<string, Float64Array>();
  const embedOne = async (text: string): Promise<Float64Array> => {
    if (opts.embed) {
      const [vector] = await opts.embed([text]);
      return vector ?? embed(text);
    }
    return embed(text);
  };
  const vectorFor = async (memory: Memory): Promise<Float64Array> => {
    const cached = vectors.get(memory.id);
    if (cached) return cached;
    const vector = await embedOne(memory.content);
    vectors.set(memory.id, vector);
    return vector;
  };
  const adapter: InMemoryAdapter = {
    entries,
    capabilities: { temporalValidity: true, metadataFilters: true, transactions: false, vectorSearch: true, export: true },
    async write(memory) {
      entries.set(memory.id, memory);
      if (opts.embed) vectors.set(memory.id, await embedOne(memory.content));
      else vectors.delete(memory.id);
      return memory.id;
    },
    async search(query, filters, k) {
      const qv = await embedOne(query);
      const hits: AdapterHit[] = [];
      for (const memory of entries.values()) {
        if (memory.status !== "active") continue;
        if (filters.kinds && !filters.kinds.includes(memory.kind)) continue;
        if (!scopeAllows(memory.scope, filters.scope)) continue;
        hits.push({ memoryId: memory.id, score: cosine(qv, await vectorFor(memory)) });
      }
      hits.sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId));
      return hits.slice(0, k);
    },
    async get(id) {
      return entries.get(id) ?? null;
    },
    async update(id, patch) {
      const existing = entries.get(id);
      if (existing) {
        entries.set(id, { ...existing, ...patch });
        if (patch.content !== undefined && patch.content !== existing.content) vectors.delete(id);
      }
    },
    async delete(id) {
      entries.delete(id);
      vectors.delete(id);
    },
    async *export() {
      for (const memory of entries.values()) yield memory;
    },
  };
  return adapter;
}
