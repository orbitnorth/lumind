import test from "node:test";
import assert from "node:assert/strict";
import { bm25Scores, createLumind, extractKeySentences, planQuery, termMatchesText } from "../packages/sdk/src/index.ts";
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
  await lm.close();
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
  await lm.close();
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
  await lm.close();
});

test("evidence: extractKeySentences skips speaker-prefix greetings and pure chat filler", () => {
  const plan = planQuery("When did Andrew start his new job as a financial analyst?");
  const turn = "Andrew: Hey Audrey! So, I started a new job as a Financial Analyst last week - it's been quite a change. How about you?";
  const picked = extractKeySentences(turn, plan, 2, true);
  assert.equal(picked.length, 1);
  assert.ok(picked[0]!.includes("Financial Analyst last week"), `expected job sentence, got: ${picked[0]}`);
  assert.ok(!/Hey Audrey/i.test(picked.join(" ")), "greeting must be excluded");

  assert.deepEqual(extractKeySentences("Andrew: Will do!", plan, 2, true), []);
  assert.deepEqual(extractKeySentences("John: Me too.", planQuery("What items does John collect?"), 2, true), []);
  assert.deepEqual(extractKeySentences("John: That's great Tim!", planQuery("What items does John collect?"), 2, true), []);
});

test("packer: Key Facts digest surfaces highest-scoring sentence with resolved date instead of turn greeting", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-06-01T00:00:00.000Z" });
  const scope = { namespace: "chat" };
  await lm.remember({
    content: "Andrew: Hey Audrey! So, I started a new job as a Financial Analyst last week - it's been quite a change.",
    scope,
    metadata: { passage: 1, role: "user", sessionDate: "1:10 pm on 27 March, 2023" },
  });
  await lm.remember({
    content: "Andrew: I also accepted the Financial Analyst offer yesterday and ordered a laptop.",
    scope,
    metadata: { passage: 2, role: "user", sessionDate: "1:10 pm on 20 March, 2023" },
  });
  await lm.remember({
    content: "Andrew: Will do! Thanks!",
    scope,
    metadata: { passage: 3, role: "user", sessionDate: "1:10 pm on 1 April, 2023" },
  });
  const packed = await lm.pack({
    query: "When did Andrew start his new job as a financial analyst?",
    scope,
    budgetTokens: 800,
  });
  const digest = packed.context.split("## Primary Evidence")[0] ?? "";
  assert.ok(digest.includes("2023-03-20"), `expected resolved date 2023-03-20 in digest:\n${digest}`);
  assert.ok(!/Hey Audrey|Will do/i.test(digest), `digest should exclude chat greetings:\n${digest}`);
  await lm.close();
});

test("text & evidence: derivational stem matching connects collect<->collection without mangling stopwords", () => {
  const docs = [
    "John: That is great Tim. I love talking about my sneaker collection.",
    "John: I also like to collect jerseys on weekends.",
    "John: What a great question about section two!",
  ];
  const scores = bm25Scores("What items does John collect?", docs);
  assert.ok(scores[0]! > scores[2]!, `sneaker collection (${scores[0]}) must outrank unrelated question (${scores[2]})`);
  assert.ok(scores[1]! > scores[2]!, `collect jerseys (${scores[1]}) must outrank unrelated question (${scores[2]})`);
  assert.equal(termMatchesText("my sneaker collection", "collect"), true);
  assert.equal(termMatchesText("i like to collect jerseys", "collection"), true);
  assert.equal(termMatchesText("that is a good quest", "question"), false);
});

test("packer: drops pure chat sign-offs to preserve budget and renders month/year precision for relative months", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-08-01T00:00:00.000Z" });
  const scope = { namespace: "chat" };
  await lm.remember({
    content: "Joanna: Bye Nate!",
    scope,
    metadata: { passage: 1, role: "user", sessionDate: "10:00 am on 16 July, 2023" },
  });
  await lm.remember({
    content: "Audrey: Yep ttyl!",
    scope,
    metadata: { passage: 1, role: "user", sessionDate: "10:00 am on 16 July, 2023" },
  });
  await lm.remember({
    content: "John: Take care and have a good one!",
    scope,
    metadata: { passage: 1, role: "user", sessionDate: "10:00 am on 16 July, 2023" },
  });
  await lm.remember({
    content: "John: I'm stoked for my game in Seattle next month!",
    scope,
    metadata: { passage: 2, role: "user", sessionDate: "4:21 pm on 16 July, 2023" },
  });
  const packed = await lm.pack({
    query: "When is John's game in Seattle?",
    scope,
    budgetTokens: 400,
  });
  assert.ok(!packed.context.includes("Bye Nate"), "sign-off must be excluded from pack");
  assert.ok(!packed.context.includes("Yep ttyl"), "ttyl must be excluded from pack");
  assert.ok(!packed.context.includes("Take care and have a good one"), "farewell must be excluded from pack");
  assert.ok(packed.context.includes(`"next month"=2023-08 (month)`), `expected month-level precision:\n${packed.context}`);
  assert.ok(!packed.context.includes(`"next month"=2023-08-16`), "must not emit misleading exact day for next month");
  await lm.close();
});

test("evidence: short factual sentences survive into Key Facts, filler still excluded", () => {
  const milkPlan = planQuery("When did I buy milk?");
  assert.deepEqual(extractKeySentences("I buy milk.", milkPlan, 2, true), ["I buy milk."]);
  assert.deepEqual(extractKeySentences("I paid $25.", planQuery("How much did I pay?"), 2, true), ["I paid $25."]);
  assert.deepEqual(extractKeySentences("Will do!", milkPlan, 2, true), []);
  assert.deepEqual(extractKeySentences("Me too.", milkPlan, 2, true), []);
  // Preference fallback: no explicit cue, but a usable declarative sentence exists.
  const picked = extractKeySentences("My desk faces the north window.", planQuery("What do I prefer for my workspace setup?"), 2, true);
  assert.deepEqual(picked, ["My desk faces the north window."]);
});

test("packer: factual temporal closer is not dropped as a sign-off", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-08-01T00:00:00.000Z" });
  const scope = { namespace: "chat2" };
  await lm.remember({
    content: "Alex: See you tomorrow!",
    scope,
    metadata: { passage: 1, role: "user", sessionDate: "10:00 am on 1 August, 2023" },
  });
  await lm.remember({
    content: "Alex: Bye for now, take care!",
    scope,
    metadata: { passage: 2, role: "user", sessionDate: "10:05 am on 1 August, 2023" },
  });
  const packed = await lm.pack({ query: "When will I see Alex?", scope, budgetTokens: 400 });
  assert.ok(packed.context.includes("See you tomorrow"), `temporal closer must be packed:\n${packed.context}`);
  assert.ok(!packed.context.includes("Bye for now"), `pure sign-off must still be dropped:\n${packed.context}`);
  await lm.close();
});

test("packer: Key Facts digest keeps one fact per session under a tight budget", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-08-01T00:00:00.000Z" });
  const scope = { namespace: "breadth" };
  const rows: Array<[string, string]> = [
    ["John: I love talking about my sneaker collection from New York.", "10:00 am on 1 March, 2023"],
    ["John: I also like to collect vintage jerseys on weekends.", "10:00 am on 2 April, 2023"],
    ["John: Lately I collect vinyl records and play them often.", "10:00 am on 3 May, 2023"],
  ];
  for (let i = 0; i < rows.length; i++) {
    await lm.remember({
      content: rows[i]![0],
      scope,
      metadata: { passage: i + 1, role: "user", sessionDate: rows[i]![1] },
    });
  }
  const packed = await lm.pack({ query: "What does John collect?", scope, budgetTokens: 400 });
  const digest = packed.context.split("## Primary Evidence")[0] ?? "";
  for (const word of ["sneaker", "jerseys", "vinyl records"]) {
    assert.ok(digest.includes(word), `digest must include ${word}:\n${digest}`);
  }
  await lm.close();
});
