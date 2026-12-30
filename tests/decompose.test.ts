import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLumind, decomposeQuery, sanitizeSubQueries } from "../packages/sdk/src/index.ts";

function tempDb(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lumind-"));
  return join(dir, name);
}

test("decomposeQuery: simple factual query returns empty", () => {
  assert.deepEqual(decomposeQuery("What is my Wi-Fi password?"), []);
  assert.deepEqual(decomposeQuery("What is Alice's favorite color?"), []);
});

test("decomposeQuery: comparison/multi-aspect query returns distinct aspects", () => {
  const out = decomposeQuery("Which is more expensive, the MacBook or the Dell monitor?");
  assert.ok(out.length >= 2);
  const joined = out.join(" | ").toLowerCase();
  assert.match(joined, /macbook/);
  assert.match(joined, /dell|monitor/);
  // no duplicate of original
  assert.ok(!out.some((q) => q.toLowerCase() === "which is more expensive, the macbook or the dell monitor?"));
});

test("decomposeQuery: broad list query preserves subject", () => {
  const out = decomposeQuery("What activities does Caroline partake in?");
  assert.ok(out.length >= 1);
  assert.ok(out.every((q) => q.toLowerCase().includes("caroline")));
});

test("sanitizeSubQueries: strips numbering, dedupes, enforces max, ignores non-strings", () => {
  const out = sanitizeSubQueries("original question", [
    "1. first thing",
    "- second thing",
    "FIRST THING",
    42,
    "",
    "third thing",
    "fourth thing",
  ], 2);
  assert.deepEqual(out, ["first thing", "second thing"]);
});

test("pack() with injected queryDecomposer records subQueries and decomposerUsed", async () => {
  const db = tempDb("decompose.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    queryDecomposer: (q) => ["alpha topic", "beta topic"],
  });
  try {
    await lm.remember({ content: "Alice likes hiking in the mountains.", scope: { userId: "u1" } });
    await lm.remember({ content: "Alice enjoys painting landscapes.", scope: { userId: "u1" } });
    const packed = await lm.pack({ query: "What activities does Alice do?", budgetTokens: 500, scope: { userId: "u1" } });
    assert.deepEqual(packed.manifest.retrieval.subQueries, ["alpha topic", "beta topic"]);
    assert.equal(packed.manifest.retrieval.decomposerUsed, true);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("pack() fails closed to deterministic when queryDecomposer throws", async () => {
  const db = tempDb("decompose-fallback.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    queryDecomposer: () => { throw new Error("boom"); },
  });
  try {
    await lm.remember({ content: "Caroline signed up for a pottery class.", scope: { userId: "u1" } });
    await lm.remember({ content: "Caroline went hiking last weekend.", scope: { userId: "u1" } });
    const packed = await lm.pack({ query: "What activities does Caroline partake in?", budgetTokens: 500, scope: { userId: "u1" } });
    // deterministic fallback should still produce subject-scoped subqueries
    assert.ok((packed.manifest.retrieval.subQueries?.length ?? 0) >= 1);
    assert.equal(packed.manifest.retrieval.decomposerUsed, undefined);
    assert.ok((packed.manifest.retrieval.subQueries ?? []).every((q) => q.toLowerCase().includes("caroline")));
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("pack() with decompose: off skips decomposition", async () => {
  const db = tempDb("decompose-off.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    queryDecomposer: () => ["should not be used"],
  });
  try {
    await lm.remember({ content: "Alice likes hiking in the mountains.", scope: { userId: "u1" } });
    const packed = await lm.pack({ query: "What activities does Alice do?", budgetTokens: 500, scope: { userId: "u1" }, decompose: "off" });
    assert.equal(packed.manifest.retrieval.subQueries, undefined);
    assert.equal(packed.manifest.retrieval.decomposerUsed, undefined);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});
