import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("P3: comparison pack keeps both sides when available", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const scope = { userId: "u1" };
  await lm.remember({ content: "I set up the smart thermostat on March 5.", scope, kind: "episodic" });
  await lm.remember({ content: "I installed the mesh network system on March 20.", scope, kind: "episodic" });
  const packed = await lm.pack({ query: "Which device did I set up first, the smart thermostat or the mesh network system?", scope, budgetTokens: 400 });
  const ctx = packed.context.toLowerCase();
  assert.ok(ctx.includes("smart thermostat"));
  assert.ok(ctx.includes("mesh network"));
  lm.close();
});
