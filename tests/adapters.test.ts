import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryAdapter, createSqliteAdapter, type Adapter } from "../packages/adapters/src/index.ts";
import type { Memory } from "../packages/core/src/index.ts";

function memory(id: string, content: string, scope: Memory["scope"]): Memory {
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

test("adapters: in-memory and SQLite satisfy the same contract", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-adapters-"));
  const sqlite = createSqliteAdapter({ dbPath: join(dir, "adapter.db") });
  const adapters: Adapter[] = [createInMemoryAdapter(), sqlite];
  try {
    for (const adapter of adapters) {
      const a = memory("mem_a", "Deploys happen on Tuesdays.", { agentId: "ops" });
      const b = memory("mem_b", "Invoices are sent monthly.", { agentId: "ops" });
      await adapter.write(a);
      await adapter.write(b);

      assert.equal((await adapter.get("mem_a"))?.content, a.content);
      const hits = await adapter.search("deploy schedule tuesday", { scope: { agentId: "ops" } }, 5);
      assert.equal(hits[0]?.memoryId, "mem_a");
      assert.equal((await adapter.search("deploy", { scope: { agentId: "other" } }, 5)).length, 0);
      assert.equal((await adapter.search("deploy", { kinds: ["procedural"] }, 5)).length, 0);

      await adapter.update("mem_a", { importance: 0.95 });
      assert.equal((await adapter.get("mem_a"))?.importance, 0.95);

      const exported: Memory[] = [];
      for await (const m of adapter.export()) exported.push(m);
      assert.equal(exported.length, 2);

      await adapter.delete("mem_b");
      assert.equal(await adapter.get("mem_b"), null);
    }
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
