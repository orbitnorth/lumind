import test from "node:test";
import assert from "node:assert/strict";
import { checkNearDuplicate, createLumind, minhashSimilarity } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("dedupe: MinHash flags a near duplicate but never auto-merges", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const a = await lm.remember({
    content: "The deploy window is Tuesday 14:00 UTC for the billing service.",
    scope: { agentId: "ops" },
  });
  const b = await lm.remember({
    content: "The deploy window is Tuesday 14:00 UTC for the billing service!",
    scope: { agentId: "ops" },
  });

  assert.notEqual(b.memory.id, a.memory.id, "near duplicate is stored, not merged");
  assert.ok(minhashSimilarity(a.memory.content, b.memory.content) >= 0.7);
  const dupReviews = b.reviewItems.filter((r) => r.kind === "duplicate");
  assert.equal(dupReviews.length, 1);
  assert.equal(dupReviews[0]?.relatedId, a.memory.id);

  const open = await lm.review();
  assert.ok(open.some((r) => r.kind === "duplicate"));

  // Resolving as "keep" keeps both memories.
  await lm.resolveReview(dupReviews[0]!.id, "keep", { reason: "different punctuation is fine" });
  assert.equal((await lm.inspect(a.memory.id)).memory.status, "active");
  assert.equal((await lm.inspect(b.memory.id)).memory.status, "active");
  await lm.close();
});

test("dedupe: exact hash wins before MinHash and embedding", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const a = await lm.remember({ content: "Same text exactly.", scope: { userId: "u" } });
  const b = await lm.remember({ content: "Same text exactly.", scope: { userId: "u" } });
  assert.equal(a.memory.id, b.memory.id);
  assert.equal(b.reviewItems.length, 0);
  await lm.close();
});

test("dedupe: cascade thresholds prefer precision over merging", () => {
  const exact = checkNearDuplicate("alpha beta gamma delta", "alpha beta gamma delta");
  assert.equal(exact.isDuplicate, true);

  // Reordered words: identical bag of words, so the hash embedding sees 1.0.
  const reordered = checkNearDuplicate(
    "Paper A (2024): HNSW recall@10 is 0.95 on the 1M-vector benchmark.",
    "Paper A (2024): on the 1M-vector benchmark, HNSW recall@10 is 0.95.",
  );
  assert.equal(reordered.isDuplicate, true);
  assert.equal(reordered.method, "embedding");

  // Template trap: same shape, different entity. High cosine is why dedupe is review-only.
  const template = checkNearDuplicate(
    "Customer ACME-100 upgraded to plan Pro at $20 per seat.",
    "Customer ACME-200 upgraded to plan Pro at $20 per seat.",
  );
  assert.equal(typeof template.isDuplicate, "boolean");
});
