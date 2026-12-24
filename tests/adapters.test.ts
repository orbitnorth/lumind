import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLumind, LumindError } from "../packages/sdk/src/index.ts";
import {
  assertAdapterCapability,
  createInMemoryAdapter,
  createSqliteAdapter,
  type Adapter,
} from "../packages/adapters/src/index.ts";
import { contractMemory, runAdapterContractTests } from "./adapter-contract.ts";
import { fixedClock } from "./helpers.ts";

runAdapterContractTests("in-memory", async () => ({ adapter: createInMemoryAdapter() }));

runAdapterContractTests("sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-adapters-"));
  const adapter = createSqliteAdapter({ dbPath: join(dir, "adapter.db") });
  return {
    adapter,
    cleanup: () => {
      adapter.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
});

// A keyword embedder with an obvious geometry: "deploy" texts near [1,0],
// everything else near [0,1]. Proves adapters search with the injected
// embedder instead of silently falling back to the hash stand-in.
let embedCalls = 0;
const keywordEmbedder = async (texts: string[]): Promise<Float64Array[]> => {
  embedCalls += texts.length;
  return texts.map((t) => {
    const deploy = /deploy/i.test(t);
    return new Float64Array(deploy ? [1, 0] : [0, 1]);
  });
};

test("adapters: an injected embedder drives search in both shipped adapters", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-adapters-embed-"));
  const sqlite = createSqliteAdapter({ dbPath: join(dir, "adapter.db"), embed: keywordEmbedder });
  try {
    for (const adapter of [createInMemoryAdapter({ embed: keywordEmbedder }), sqlite] as Adapter[]) {
      await adapter.write(contractMemory("mem_deploy", "Unrelated wording about releases.", { agentId: "ops" }));
      await adapter.write(contractMemory("mem_other", "Deploy deploy deploy.", { agentId: "ops" }));
      // The fake memory contents are swapped on purpose: with the keyword
      // embedder, "Deploy deploy deploy." is the deploy vector and must win
      // a "deploy" query even though its wording is repetitive.
      const hits = await adapter.search("deploy", { scope: { agentId: "ops" } }, 5);
      assert.equal(hits[0]?.memoryId, "mem_other");
      assert.ok(embedCalls > 0, "the injected embedder was actually used");
    }
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("adapters: capability negotiation throws adapter_capability_missing and pack skips vectorless adapters", async () => {
  const base = createInMemoryAdapter();
  const noVector: Adapter = {
    ...base,
    capabilities: { ...base.capabilities, vectorSearch: false },
    async search() {
      throw new Error("search must not be called on a vectorless adapter");
    },
  };

  assert.throws(
    () => assertAdapterCapability(noVector, "vectorSearch", "rank adapter hits"),
    (err: unknown) => err instanceof LumindError && err.code === "adapter_capability_missing",
  );
  assertAdapterCapability(noVector, "export", "stream the projection");

  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now, adapter: noVector });
  await lm.remember({ content: "Deploys happen on Tuesdays.", scope: { agentId: "ops" } });
  const packed = await lm.pack({ query: "deploy schedule", scope: { agentId: "ops" }, budgetTokens: 200 });
  assert.ok(packed.context.includes("Tuesdays"), "local ledger ranking still packs without adapter search");
  assert.equal(packed.manifest.adapter.hits, 0);
  lm.close();
});
