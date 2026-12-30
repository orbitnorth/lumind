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
