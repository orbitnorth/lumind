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
  lm.close();
});
