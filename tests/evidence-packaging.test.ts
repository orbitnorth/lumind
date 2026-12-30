import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("packer: evidence tags and structured signals", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const scope = { userId: "u1" };
  await lm.remember({ content: "I set up the smart thermostat on March 5.", scope, kind: "episodic", metadata: { passage: 2, chunkIndex: 0, totalChunks: 3, chunkParent: "p2" } });
  await lm.remember({ content: "I upgraded to a mesh network system on March 20.", scope, kind: "episodic", metadata: { passage: 2, chunkIndex: 1, totalChunks: 3, chunkParent: "p2" } });
  const packed = await lm.pack({ query: "Which device did I set up first, the smart thermostat or the mesh network system?", scope, budgetTokens: 400 });
  assert.match(packed.context, /\(p2 c1\/3\)/, "includes passage/chunk tag");
  const mems = await lm.recall({ query: "smart thermostat March 5", scope, k: 10 });
  const sig = (mems[0]?.memory.metadata as any)?.signals;
  assert.ok(sig, "signals extracted");
  assert.ok(Array.isArray(sig.dates) && sig.dates.length >= 1, "date signal");
  assert.ok(Array.isArray(sig.numbers) && sig.numbers.includes("5"), "number signal");
  lm.close();
});

test("packer: Key Facts digest distills chronological query-matched sentences above raw blocks", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-06-01T00:00:00.000Z" });
  const scope = { userId: "u1" };
  await lm.remember({
    content: "That is super helpful, thanks! I am happy to say I set a personal best time in a charity 5K run with a time of 27:12. Any tips for recovery?",
    scope,
    metadata: { sessionDate: "2023/05/25 (Thu) 20:21", role: "user" },
  });
  await lm.remember({
    content: "I am training for another charity 5K run coming up. By the way, I am hoping to beat my personal best time of 25:50 this time around.",
    scope,
    metadata: { sessionDate: "2023/05/27 (Sat) 10:20", role: "user" },
  });
  const packed = await lm.pack({
    query: "What was my personal best time in the charity 5K run?",
    scope,
    budgetTokens: 600,
  });
  assert.ok(packed.context.includes("## Key Facts"), "emits Key Facts digest");
  const digest = packed.context.split("## Primary Evidence")[0] ?? "";
  const idxOld = digest.indexOf("27:12");
  const idxNew = digest.indexOf("25:50");
  assert.ok(idxOld >= 0 && idxNew >= 0, "both times distilled into Key Facts");
  assert.ok(idxOld < idxNew, "older fact emitted before newer update in Key Facts");
  assert.ok(packed.tokens <= 600, "strictly respects budget");
  lm.close();
});

test("packer: BM25 inflection matching and round-robin Key Facts for multi-session counts", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-06-01T00:00:00.000Z" });
  const scope = { userId: "u1" };
  await lm.remember({
    content: "I had a great experience at the shop where I bought my helmet for $120.",
    scope,
    metadata: { passage: 1, chunkParent: "p1", chunkIndex: 0, totalChunks: 2, sessionDate: "2023/05/05 (Fri) 09:00", role: "user" },
  });
  await lm.remember({
    content: "I recently got bike lights installed for $40 on my road bike.",
    scope,
    metadata: { passage: 2, chunkParent: "p2", chunkIndex: 0, totalChunks: 2, sessionDate: "2023/05/06 (Sat) 09:00", role: "user" },
  });
  await lm.remember({
    content: "My bike tune-up needed a $25 chain replacement.",
    scope,
    metadata: { passage: 3, chunkParent: "p3", chunkIndex: 0, totalChunks: 2, sessionDate: "2023/05/07 (Sun) 09:00", role: "user" },
  });
  // Verify plural/singular inflection matching in recall() ("cocktails" <-> "cocktail")
  await lm.remember({
    content: "I mixed refreshing summer cocktails with fresh lime juice.",
    scope,
    metadata: { passage: 4, sessionDate: "2023/05/08 (Mon) 09:00", role: "user" },
  });

  const hits = await lm.recall({ query: "cocktail recipe", scope, k: 5 });
  assert.ok((hits[0]?.paths.bm25 ?? 0) > 0, "BM25 matches inflected 'cocktails' for 'cocktail'");

  const packed = await lm.pack({
    query: "How much total money have I spent on bike expenses?",
    scope,
    budgetTokens: 800,
  });
  const digest = packed.context.split("## Primary Evidence")[0] ?? "";
  assert.ok(digest.includes("$40"), "bike lights $40 in digest");
  assert.ok(digest.includes("$25"), "chain replacement $25 in digest");
  assert.ok(packed.tokens <= 800, "strictly respects budget");
  lm.close();
});
