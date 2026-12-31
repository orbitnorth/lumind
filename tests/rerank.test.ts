import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blendRerankScores,
  createLumind,
  KNOWN_LOCAL_MODELS,
  LocalOnnxEmbeddingProvider,
  LocalOnnxReranker,
  localRerankerAvailable,
} from "../packages/sdk/src/index.ts";

function tempDb(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lumind-"));
  return join(dir, name);
}

test("rerank: blendRerankScores normalizes logits and obeys alpha", () => {
  const blended = blendRerankScores(
    [{ id: "a", score: 0.2 }, { id: "b", score: 0.9 }],
    [{ id: "a", score: 5.0 }, { id: "b", score: -1.0 }],
    0.6,
  );
  // a gets high rerank norm (1), b gets low (0)
  assert.ok((blended.get("a") ?? 0) > (blended.get("b") ?? 1));
  // alpha=0 keeps retrieval scores
  const keep = blendRerankScores(
    [{ id: "a", score: 0.2 }, { id: "b", score: 0.9 }],
    [{ id: "a", score: 5.0 }, { id: "b", score: -1.0 }],
    0,
  );
  assert.equal(keep.get("a"), 0.2);
  assert.equal(keep.get("b"), 0.9);
});

test("rerank: injected reranker promotes semantic winner and records manifest", async () => {
  const db = tempDb("rerank.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    reranker: {
      modelId: "test-reranker",
      kind: "custom",
      async rerank(_query, candidates) {
        return candidates.map((c) => ({ id: c.id, score: c.text.includes("capital of France") ? 10 : -10 }));
      },
    },
  });
  try {
    await lm.remember({ content: "I like eating apples and bananas.", scope: { userId: "u1" } });
    await lm.remember({ content: "Paris is the capital of France.", scope: { userId: "u1" } });
    const packed = await lm.pack({ query: "What is the capital of France?", budgetTokens: 500, scope: { userId: "u1" }, k: 10 });
    assert.equal(packed.items[0]?.preview.includes("capital of France"), true);
    assert.equal(packed.manifest.retrieval.reranker?.modelId, "test-reranker");
    assert.ok((packed.manifest.retrieval.reranker?.candidatesReranked ?? 0) >= 2);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("rerank: throwing reranker fails closed gracefully", async () => {
  const db = tempDb("rerank-fail.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    reranker: {
      modelId: "boom-reranker",
      kind: "custom",
      async rerank() { throw new Error("boom"); },
    },
  });
  try {
    await lm.remember({ content: "Paris is the capital of France.", scope: { userId: "u1" } });
    await lm.remember({ content: "Berlin is in Germany.", scope: { userId: "u1" } });
    const packed = await lm.pack({ query: "capital of France", budgetTokens: 500, scope: { userId: "u1" } });
    assert.ok(packed.items.length >= 1);
    assert.equal(packed.manifest.retrieval.reranker?.fallback, true);
    assert.equal(packed.manifest.retrieval.reranker?.candidatesReranked, 0);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("rerank: request.rerank=false bypasses configured reranker", async () => {
  const db = tempDb("rerank-off.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    reranker: {
      modelId: "test-reranker",
      kind: "custom",
      async rerank() { throw new Error("should not run"); },
    },
  });
  try {
    await lm.remember({ content: "Paris is the capital of France.", scope: { userId: "u1" } });
    const packed = await lm.pack({ query: "capital of France", budgetTokens: 500, scope: { userId: "u1" }, rerank: false });
    assert.equal(packed.manifest.retrieval.reranker, undefined);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("rerank: BGE model spec has dimensions/prefix and embedQueries prepends prefix", async () => {
  const spec = KNOWN_LOCAL_MODELS["Xenova/bge-base-en-v1.5"];
  assert.equal(spec?.dimensions, 768);
  assert.match(spec?.queryPrefix ?? "", /Represent this sentence/);

  // embedQueries should prepend prefix without mutating embed() input path.
  const calls: string[][] = [];
  class FakeLocal extends LocalOnnxEmbeddingProvider {
    override async embed(texts: string[]): Promise<number[][]> {
      calls.push(texts);
      return texts.map(() => [1, 0, 0]);
    }
  }
  const p = new FakeLocal({ modelId: "Xenova/bge-base-en-v1.5", dimensions: 3 });
  await p.embed(["doc text"]);
  await p.embedQueries?.(["query text"]);
  assert.deepEqual(calls[0], ["doc text"]);
  assert.equal(calls[1]?.[0]?.startsWith("Represent this sentence"), true);
  assert.equal(calls[1]?.[0]?.endsWith("query text"), true);
});

test("rerank: real local ONNX cross-encoder ranks relevant passage first (skipped unless cached)", async (t) => {
  if (!localRerankerAvailable()) {
    t.skip("local reranker model not cached (run: node scripts/fetch-embedding-model.mjs --reranker)");
    return;
  }
  const reranker = new LocalOnnxReranker();
  const results = await reranker.rerank("capital of France", [
    { id: "apples", text: "I like eating apples" },
    { id: "paris", text: "Paris is the capital of France" },
  ]);
  const byId = new Map(results.map((r) => [r.id, r.score]));
  const paris = byId.get("paris") ?? -Infinity;
  const apples = byId.get("apples") ?? Infinity;
  assert.ok(paris > apples, `relevant (${paris}) must outscore irrelevant (${apples})`);
  assert.notEqual(paris, apples, "raw logits must differ (softmax-collapse regression guard)");
});
