import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HashEmbeddingProvider,
  LocalOnnxEmbeddingProvider,
  createEstimateTokenizer,
  createLumind,
  defaultTokenizer,
  localModelAvailable,
  resolveEmbeddingProvider,
} from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

// ---------------------------------------------------------------- tokenizer

test("tokenizer: exact counts for known strings match the BPE encoding", () => {
  const tokenizer = defaultTokenizer();
  assert.equal(tokenizer.exact, true);
  assert.equal(tokenizer.id, "gpt-tokenizer/o200k_base");

  const known: [string, number][] = [
    ["hello world", 2],
    ["Lumind compiles a token-budgeted context.", 10],
    ["The quick brown fox jumps over the lazy dog.", 10],
    ["Customer prefers invoices by email.", 6],
    ["function add(a: number, b: number) { return a + b; }", 17],
    ["", 0],
  ];
  for (const [text, count] of known) {
    assert.equal(tokenizer.count(text), count, `count(${JSON.stringify(text)})`);
    assert.equal(tokenizer.encode?.(text).length, count, `encode(${JSON.stringify(text)})`);
  }
});

test("tokenizer: the ~4 chars/token estimate is only an explicit fallback", () => {
  const estimate = createEstimateTokenizer();
  assert.equal(estimate.exact, false);
  assert.match(estimate.id, /estimate/);
  assert.equal(estimate.count("abcdefgh"), 2);
  assert.equal(estimate.count("a"), 1);
});

test("tokenizer: the manifest reports tokenizer counts exactly and enforces them", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now, embedding: "hash", tokenizer: "o200k" });
  for (let i = 0; i < 10; i++) {
    await lm.remember({ content: `Note ${i}: the canary deploy rolls back on error ${i}.`, scope: { userId: "u" } });
  }
  const packed = await lm.pack({ query: "canary deploy rollback", scope: { userId: "u" }, budgetTokens: 40 });
  assert.equal(packed.manifest.tokenizer.id, defaultTokenizer().id);
  assert.equal(packed.manifest.tokenizer.exact, true);
  assert.equal(packed.manifest.used, packed.tokens);
  assert.equal(packed.tokens, defaultTokenizer().count(packed.context));
  assert.ok(packed.tokens <= 40, `${packed.tokens} <= 40`);

  // The estimate fallback is labelled, not silently substituted.
  const estimated = createLumind({ dbPath: ":memory:", clock: fixedClock().now, embedding: "hash", tokenizer: "estimate" });
  await estimated.remember({ content: "A fact for the estimate fallback.", scope: { userId: "u" } });
  const estPack = await estimated.pack({ query: "estimate fallback", scope: { userId: "u" }, budgetTokens: 30 });
  assert.equal(estPack.manifest.tokenizer.exact, false);
  assert.equal(estPack.manifest.used, Math.max(1, Math.ceil(estPack.context.length / 4)));
  await estimated.close();
  await lm.close();
});

// ---------------------------------------------------------------- embedding

test("embedding: hash provider is deterministic with stable dimensions", async () => {
  const provider = new HashEmbeddingProvider();
  assert.equal(provider.dimensions, 384);
  const a = await provider.embed(["customer prefers email", "deploy on tuesday"]);
  const b = await provider.embed(["customer prefers email", "deploy on tuesday"]);
  assert.equal(a.length, 2);
  for (const vector of a) {
    assert.equal(vector.length, provider.dimensions);
    const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-9, `normalized (${norm})`);
  }
  assert.deepEqual(a, b);
  assert.notDeepEqual(a[0], a[1]);
});

test("embedding: auto picks the local model only when it is cached", () => {
  const missing = resolveEmbeddingProvider("auto", { cacheDir: join(tmpdir(), "lumind-no-such-model-cache") });
  assert.equal(missing.kind, "hash");
  if (localModelAvailable()) {
    const local = resolveEmbeddingProvider("auto");
    assert.equal(local.kind, "local-onnx");
    assert.equal(local.dimensions, 384);
  }
});

test("embedding: local ONNX MiniLM returns stable 384d vectors and semantic similarity", { timeout: 120_000 }, async (t) => {
  if (!localModelAvailable()) {
    t.skip("local model not cached; run `pnpm model:fetch`");
    return;
  }
  const provider = new LocalOnnxEmbeddingProvider();
  const [a, aAgain, paraphrase, unrelated] = await provider.embed([
    "Customer prefers invoices by email.",
    "Customer prefers invoices by email.",
    "The client wants bills sent over email.",
    "The office opens at nine in the morning.",
  ]);
  assert.equal(a?.length, 384);
  assert.equal(paraphrase?.length, 384);
  assert.deepEqual(a, aAgain, "same text, same vector");
  const dot = (x: number[], y: number[]): number => x.reduce((sum, v, i) => sum + v * (y[i] as number), 0);
  const close = dot(a as number[], paraphrase as number[]);
  const far = dot(a as number[], unrelated as number[]);
  assert.ok(close > far, `paraphrase ${close.toFixed(3)} > unrelated ${far.toFixed(3)}`);
});

// ---------------------------------------------------------------- re-embedding

test("embedding: model change leaves old vectors stored and reembed migrates them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-reembed-"));
  const dbPath = join(dir, "memory.db");
  const clock = fixedClock();
  try {
    const old = createLumind({
      dbPath,
      clock: clock.now,
      embedding: new HashEmbeddingProvider({ modelId: "hash-test-v1" }),
      tokenizer: "o200k",
    });
    const texts = ["Acme is on the Enterprise plan.", "Invoices go to billing@acme.example.", "The contract renews in May."];
    for (const content of texts) await old.remember({ content, scope: { orgId: "acme" } });
    const before = await old.embeddingStatus();
    assert.equal(before.modelId, "hash-test-v1");
    assert.equal(before.current, 3);
    assert.equal(before.stale, 0);
    await old.close();

    const changed = createLumind({
      dbPath,
      clock: clock.now,
      embedding: new HashEmbeddingProvider({ modelId: "hash-test-v2" }),
      tokenizer: "o200k",
    });
    const stale = await changed.embeddingStatus();
    assert.equal(stale.modelId, "hash-test-v2");
    assert.equal(stale.current, 0);
    assert.equal(stale.stale, 3, "old-model vectors are kept, keyed by model id");
    assert.equal(stale.missing, 3);

    const report = await changed.reembed();
    assert.equal(report.embedded, 3);
    assert.equal(report.skipped, 0);
    assert.deepEqual(report.fromModels, ["hash-test-v1"]);
    const after = await changed.embeddingStatus();
    assert.equal(after.current, 3);
    assert.equal(after.stale, 3);
    assert.equal(after.missing, 0);

    // The migration is recorded once in the ledger, under the new model id.
    const events = await changed.ledger({ entityId: "hash-test-v2" });
    assert.ok(events.some((e) => e.event === "embedding.reembedded"));

    // A forced re-run recomputes; pruning removes the old model's rows.
    const forced = await changed.reembed({ force: true, pruneStale: true });
    assert.equal(forced.embedded, 3);
    assert.equal((await changed.embeddingStatus()).stale, 0);

    // Retrieval still works after the migration.
    const hits = await changed.recall({ query: "enterprise plan", scope: { orgId: "acme" }, k: 3 });
    assert.ok(hits.length > 0);
    await changed.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
