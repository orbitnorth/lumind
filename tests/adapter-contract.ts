// Reusable adapter contract suite (ADP-2). Every adapter — in-memory, SQLite,
// pgvector, future bridges — runs the same suite, so a store can be swapped
// without touching the SDK. Register a suite per adapter:
//
//   runAdapterContractTests("sqlite", async () => ({ adapter, cleanup }));
//
// This file intentionally does not match `*.test.ts`, so the runner only
// executes it through an adapter test file that registers the suites.

import test from "node:test";
import assert from "node:assert/strict";
import type { Adapter } from "../packages/adapters/src/index.ts";
import type { Memory } from "../packages/core/src/index.ts";

export function contractMemory(id: string, content: string, scope: Memory["scope"]): Memory {
  return {
    id,
    scope,
    kind: "semantic",
    content,
    contentHash: `hash_${id}`,
    source: { kind: "chat", trust: "trusted" },
    validAt: "2026-01-01T00:00:00.000Z",
    invalidAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    expiredAt: null,
    status: "active",
    sensitivity: "normal",
    importance: 0.5,
    metadata: {},
    version: 1,
    lastUsedAt: null,
    useCount: 0,
    legalHold: false,
    scores: { duplicate: 0, contradiction: 0, staleness: 0, pii: 0, missingSource: 0, quality: 1 },
  };
}

export type AdapterFactory = () => Promise<{ adapter: Adapter; cleanup?: () => void | Promise<void> }>;

export function runAdapterContractTests(name: string, make: AdapterFactory): void {
  test(`adapter contract (${name}): write, get, search, update, export, delete`, async () => {
    const { adapter, cleanup } = await make();
    try {
      const a = contractMemory("mem_a", "Deploys happen on Tuesdays.", { agentId: "ops" });
      const b = contractMemory("mem_b", "Invoices are sent monthly.", { agentId: "ops" });
      assert.equal(await adapter.write(a), "mem_a");
      await adapter.write(b);

      assert.equal((await adapter.get("mem_a"))?.content, a.content);
      assert.equal(await adapter.get("mem_missing"), null);

      const hits = await adapter.search("deploy schedule tuesday", { scope: { agentId: "ops" } }, 5);
      assert.equal(hits[0]?.memoryId, "mem_a");

      await adapter.update("mem_a", { importance: 0.95 });
      assert.equal((await adapter.get("mem_a"))?.importance, 0.95);

      const exported: Memory[] = [];
      for await (const m of adapter.export()) exported.push(m);
      assert.equal(exported.length, 2);
      assert.ok(exported.some((m) => m.id === "mem_a") && exported.some((m) => m.id === "mem_b"));

      await adapter.delete("mem_b");
      assert.equal(await adapter.get("mem_b"), null);
      const remaining: Memory[] = [];
      for await (const m of adapter.export()) remaining.push(m);
      assert.equal(remaining.length, 1);
    } finally {
      await cleanup?.();
    }
  });

  test(`adapter contract (${name}): scope and kind filters are honored`, async () => {
    const { adapter, cleanup } = await make();
    try {
      await adapter.write(contractMemory("mem_a", "Deploys happen on Tuesdays.", { agentId: "ops" }));
      assert.equal((await adapter.search("deploy", { scope: { agentId: "other" } }, 5)).length, 0);
      assert.equal((await adapter.search("deploy", { kinds: ["procedural"] }, 5)).length, 0);
      assert.ok((await adapter.search("deploy", { scope: { agentId: "ops" } }, 5)).length >= 1);
    } finally {
      await cleanup?.();
    }
  });

  test(`adapter contract (${name}): only active memories are searchable`, async () => {
    const { adapter, cleanup } = await make();
    try {
      const forgotten = { ...contractMemory("mem_x", "Deploys happen on Tuesdays.", { agentId: "ops" }), status: "forgotten" as const };
      await adapter.write(forgotten);
      assert.equal((await adapter.search("deploy", {}, 5)).length, 0);
    } finally {
      await cleanup?.();
    }
  });

  test(`adapter contract (${name}): capabilities are declared honestly`, async () => {
    const { adapter, cleanup } = await make();
    try {
      const caps = adapter.capabilities;
      for (const key of ["temporalValidity", "metadataFilters", "transactions", "vectorSearch", "export"] as const) {
        assert.equal(typeof caps[key], "boolean", `capabilities.${key} must be a boolean`);
      }
      assert.equal(caps.export, true, "export is mandatory: data must never be locked in");
    } finally {
      await cleanup?.();
    }
  });
}
