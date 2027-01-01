import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("P3: comparison pack keeps both sides even under noisy recent distractors", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now });
  const scope = { userId: "u1" };
  await lm.remember({ content: "I set up the smart thermostat on March 5.", scope, kind: "episodic" });
  await lm.remember({ content: "I installed the mesh network system on March 20.", scope, kind: "episodic" });
  // Add noisy recent distractors containing temporal keywords that used to crowd out a side.
  for (let i = 0; i < 12; i++) {
    await lm.remember({
      content: `Unrelated note ${i}: on Monday January 2nd I spent 3 weeks and 4 days organizing files, 2 months ago I finished 5 tasks.`,
      scope,
      kind: "episodic",
    });
  }
  const packed = await lm.pack({
    query: "Which device did I set up first, the smart thermostat or the mesh network system?",
    scope,
    budgetTokens: 260,
  });
  const ctx = packed.context.toLowerCase();
  assert.ok(ctx.includes("smart thermostat"), "first side preserved");
  assert.ok(ctx.includes("mesh network"), "second side preserved");
  assert.ok(packed.tokens <= 260, "strictly respects budget");
  await lm.close();
});

test("v4: multi-session concise facts survive verbose adjacent chat essays", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now });
  const scope = { userId: "u1" };
  const filler = "Here is a very detailed general guide about model building techniques including painting, weathering, priming, sanding, decals, lighting, workspace ergonomics, ventilation, safety equipment, and brush care. ".repeat(10);

  await lm.remember({
    content: "I finished building the Revell F-15 Eagle model kit last week.",
    scope,
    metadata: { chunkParent: "s1", chunkIndex: 0, totalChunks: 2, role: "user", sessionDate: "2023/05/21 (Sun) 09:04" },
  });
  await lm.remember({
    content: filler,
    scope,
    metadata: { chunkParent: "s1", chunkIndex: 1, totalChunks: 2, role: "assistant", sessionDate: "2023/05/21 (Sun) 09:04" },
  });
  await lm.remember({
    content: "I finished a Tamiya 1/48 Spitfire model kit yesterday.",
    scope,
    metadata: { chunkParent: "s2", chunkIndex: 0, totalChunks: 2, role: "user", sessionDate: "2023/05/24 (Wed) 17:52" },
  });
  await lm.remember({
    content: filler,
    scope,
    metadata: { chunkParent: "s2", chunkIndex: 1, totalChunks: 2, role: "assistant", sessionDate: "2023/05/24 (Wed) 17:52" },
  });
  await lm.remember({
    content: "I just bought a 1/24 scale Camaro model kit today.",
    scope,
    metadata: { chunkParent: "s3", chunkIndex: 0, totalChunks: 2, role: "user", sessionDate: "2023/05/29 (Mon) 20:29" },
  });
  await lm.remember({
    content: filler,
    scope,
    metadata: { chunkParent: "s3", chunkIndex: 1, totalChunks: 2, role: "assistant", sessionDate: "2023/05/29 (Mon) 20:29" },
  });

  const packed = await lm.pack({
    query: "How many model kits have I worked on or bought?",
    scope,
    budgetTokens: 260,
  });
  const ctx = packed.context.toLowerCase();
  assert.ok(ctx.includes("f-15 eagle"), "session 1 kit included");
  assert.ok(ctx.includes("spitfire"), "session 2 kit included");
  assert.ok(ctx.includes("camaro"), "session 3 kit included");
  assert.ok(packed.tokens <= 260, "strictly respects budget");
  await lm.close();
});

test("v4: state-update queries emit evidence in chronological order", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now });
  const scope = { userId: "u1" };
  await lm.remember({
    content: "I got pre-approved for $350,000 from Wells Fargo.",
    scope,
    metadata: { sessionDate: "2023/08/11 (Fri) 05:59" },
  });
  await lm.remember({
    content: "My updated pre-approved mortgage amount from Wells Fargo is $400,000.",
    scope,
    metadata: { sessionDate: "2023/11/30 (Thu) 12:13" },
  });

  const packed = await lm.pack({
    query: "What was the amount I was pre-approved for when I got my mortgage from Wells Fargo?",
    scope,
    budgetTokens: 300,
    suppressContradictions: false,
  });
  const idxOld = packed.context.indexOf("$350,000");
  const idxNew = packed.context.indexOf("$400,000");
  assert.ok(idxOld >= 0 && idxNew >= 0, "both records included");
  assert.ok(idxOld < idxNew, "older value emitted before newer update");
  await lm.close();
});
