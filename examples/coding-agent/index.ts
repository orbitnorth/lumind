// Coding agent: procedural memory.
//
// Session 1 records a failed test, the fix that worked, a verification, and a
// reusable procedure. Session 2 sees the same error again and recalls the
// procedure before doing anything, packing it under a budget.
//
// Run: node examples/coding-agent/index.ts

import { createLumind, formatManifest } from "../../packages/sdk/src/index.ts";
import { bullets, demoDatabase, describeRuntime, section } from "../lib/demo.ts";

const demo = demoDatabase("coding");
const dbPath = demo.dbPath;
console.log(`coding-agent db: ${dbPath}`);

// ---- Session 1: debug and distil a procedure ------------------------------
let lm = createLumind({ dbPath });
section("session 1: record the failure, the fix, the verification");
describeRuntime(lm);

const failure = await lm.remember({
  content: "Test auth.spec.ts failed: Cannot find module 'jsonwebtoken'.",
  kind: "episodic",
  scope: { agentId: "coder" },
  source: { kind: "tool", uri: "test-runner" },
  metadata: { test: "auth.spec.ts", error: "Cannot find module" },
});
const fix = await lm.remember({
  content: "Fix worked: pnpm add jsonwebtoken resolved Cannot find module 'jsonwebtoken'.",
  kind: "episodic",
  scope: { agentId: "coder" },
  source: { kind: "tool", uri: "shell" },
});
const verified = await lm.remember({
  content: "Verified: auth.spec.ts passes after adding jsonwebtoken.",
  kind: "episodic",
  scope: { agentId: "coder" },
  source: { kind: "tool", uri: "test-runner" },
});
const procedure = await lm.remember({
  content: "Procedure: on Cannot find module '<pkg>', run pnpm add <pkg> and rerun the test.",
  kind: "procedural",
  scope: { agentId: "coder" },
  source: { kind: "chat", trust: "trusted" },
  importance: 0.9,
});
// Unrelated repo context so the budget actually binds later.
await lm.remember({ content: "Repo uses pnpm workspaces; run tests with pnpm test.", kind: "semantic", scope: { agentId: "coder" }, source: { kind: "document", uri: "CONTRIBUTING.md" } });
await lm.remember({ content: "CI runs on Node 24 with a 10 minute timeout.", kind: "semantic", scope: { agentId: "coder" }, source: { kind: "document", uri: "ci.yml" } });
await lm.remember({ content: "The checkout integration test is flaky; retry it twice before investigating.", kind: "procedural", scope: { agentId: "coder" }, source: { kind: "chat" } });

bullets([
  `failure    ${failure.memory.id}  ${failure.memory.content}`,
  `fix        ${fix.memory.id}  ${fix.memory.content}`,
  `verified   ${verified.memory.id}  ${verified.memory.content}`,
  `procedure  ${procedure.memory.id}  ${procedure.memory.content}`,
]);
lm.close();

// ---- Session 2: the same error comes back --------------------------------
lm = createLumind({ dbPath });
section("session 2: same error reappears in another suite");

const newFailure = await lm.remember({
  content: "Test billing.spec.ts failed: Cannot find module 'jsonwebtoken'.",
  kind: "episodic",
  scope: { agentId: "coder" },
  source: { kind: "tool", uri: "test-runner" },
});
console.log(`  new failure ${newFailure.memory.id}: ${newFailure.memory.content}`);
if (newFailure.reviewItems.length > 0) {
  bullets(newFailure.reviewItems.map((r) => `review ${r.id} [${r.kind}] ${r.reason}`));
}

const hits = await lm.recall({ query: "Cannot find module jsonwebtoken", scope: { agentId: "coder" }, k: 5 });
bullets(hits.map((h) => `${h.memory.id} [${h.memory.kind}] score=${h.score.toFixed(3)}  ${h.memory.content}`));

section("pack the procedure into context under a budget");
const packed = await lm.pack({
  query: "Cannot find module jsonwebtoken",
  scope: { agentId: "coder" },
  budgetTokens: 120,
  placement: "sandwich",
  outputTokens: 300,
  // This demo is about the procedure, not contradiction triage (the research
  // example covers suppression), so both active versions stay in the pack.
  suppressContradictions: false,
});
console.log(`  context (${packed.tokens} tokens):`);
for (const line of packed.context.split("\n")) console.log(`    ${line}`);
bullets(formatManifest(packed.manifest));

section("apply the procedure and record the outcome");
await lm.remember({
  content: "Applied procedure: billing.spec.ts passed after pnpm add jsonwebtoken and a rerun.",
  kind: "episodic",
  scope: { agentId: "coder" },
  source: { kind: "tool", uri: "test-runner" },
  metadata: { procedureId: procedure.memory.id },
});
const inspected = await lm.inspect(procedure.memory.id);
console.log(`  procedure ${inspected.memory.id} useCount=${inspected.memory.useCount} quality=${inspected.memory.scores.quality}`);
bullets(inspected.versions.map((v) => `version ${v.version} by ${v.changedBy}: ${v.reason}`));
bullets(inspected.retrievals.slice(0, 3).map((r) => `retrieval ${r.eventId} included=${r.included} section=${r.section} reason=${r.reason}`));
bullets(inspected.ledger.slice(0, 4).map((l) => `ledger #${l.id} ${l.event}`));

lm.close();
demo.cleanup();
console.log("\ncoding-agent done.");
