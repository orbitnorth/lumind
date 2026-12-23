// Support agent: customer memory across sessions.
//
// Demonstrates:
// 1. memories written in one process are there in the next (SQLite ledger),
// 2. PII is masked by policy on write,
// 3. a stale fact is contradicted by a newer one and resolved through review
//    (never by silent invalidation),
// 4. one memory is forgotten on request and disappears from reads,
// 5. packing under a token budget with a manifest of what went in and out,
// 6. utility-based retention simulation vs FIFO.
//
// Run: node examples/support-agent/index.ts

import { createLumind, formatManifest, formatSimulation, type Memory } from "../../packages/sdk/src/index.ts";
import { bullets, demoDatabase, describeRuntime, section } from "../lib/demo.ts";

const demo = demoDatabase("support");
const dbPath = demo.dbPath;
console.log(`support-agent db: ${dbPath}`);

function show(label: string, m: Memory): void {
  console.log(`  ${label} ${m.id} [${m.status}] ${m.content}`);
}

// ---- Session 1: the customer chats with support ---------------------------
let lm = createLumind({ dbPath });
section("session 1: remember customer facts");
describeRuntime(lm);

const plan = await lm.remember({
  content: "Acme Corp: Enterprise plan.",
  kind: "semantic",
  scope: { userId: "usr_42", orgId: "acme" },
  source: { kind: "chat", trust: "trusted" },
  importance: 0.9,
  metadata: { pin: true },
});
const emailPref = await lm.remember({
  content: "Customer prefers invoices by email.",
  kind: "semantic",
  scope: { userId: "usr_42" },
  source: { kind: "chat", trust: "trusted" },
});
const contact = await lm.remember({
  content: "Customer contact email is jane@acme.example.",
  kind: "semantic",
  scope: { userId: "usr_42" },
  source: { kind: "chat" },
});
const timezone = await lm.remember({
  content: "Customer's timezone is Europe/Berlin.",
  kind: "semantic",
  scope: { userId: "usr_42" },
  source: { kind: "chat" },
});
const legacyApi = await lm.remember({
  content: "Customer integration uses the legacy v1 API.",
  kind: "semantic",
  scope: { userId: "usr_42" },
  source: { kind: "chat" },
});
await lm.remember({
  content: "Session note: customer also asked about SSO setup.",
  kind: "episodic",
  scope: { userId: "usr_42" },
  source: { kind: "chat" },
});
bullets([
  `${plan.memory.id}  ${plan.memory.content}  (pinned, importance ${plan.memory.importance})`,
  `${emailPref.memory.id}  ${emailPref.memory.content}`,
  `${contact.memory.id}  ${contact.memory.content}  <-- PII masked by policy on write`,
  `${timezone.memory.id}  ${timezone.memory.content}`,
  `${legacyApi.memory.id}  ${legacyApi.memory.content}`,
]);
lm.close();

// ---- Session 2: a new process, same memory --------------------------------
lm = createLumind({ dbPath });
section("session 2: recall across the restart");

const invoiceHits = await lm.recall({ query: "invoice delivery preference", scope: { userId: "usr_42" }, k: 3 });
bullets(invoiceHits.map((h) => `${h.memory.id} score=${h.score.toFixed(3)}  ${h.memory.content}`));

section("contradiction: the customer switched from email to Slack");
const slackPref = await lm.remember({
  content: "Customer prefers invoices by Slack.",
  kind: "semantic",
  scope: { userId: "usr_42" },
  source: { kind: "chat", trust: "trusted" },
});
for (const c of slackPref.contradictions) {
  console.log(`  flagged  ${c.memoryId} vs newer ${c.newerId}  (${c.kind}, ${c.confidence})  ${c.reason}`);
}
const openReviews = await lm.review();
bullets(openReviews.map((r) => `${r.id} [${r.kind}] ${r.proposedAction}  ${r.reason}`));

const contradictionReview = openReviews.find((r) => r.kind === "contradiction" && r.relatedId === slackPref.memory.id);
if (contradictionReview) {
  const resolved = await lm.resolveReview(contradictionReview.id, "supersede", { reason: "customer confirmed the Slack switch" });
  console.log(`  resolved ${contradictionReview.id}: ${resolved.id} is now [${resolved.status}] ${resolved.content}`);
}

section("forget one memory on request");
await lm.forget(timezone.memory.id, { reason: "customer asked us to delete their timezone" });
const tzHits = await lm.recall({ query: "timezone Europe Berlin", scope: { userId: "usr_42" }, k: 10 });
const tzStillVisible = tzHits.some((h) => h.memory.id === timezone.memory.id);
console.log(`  forgotten memory still in active recall: ${tzStillVisible}`);
const tzInspect = await lm.inspect(timezone.memory.id);
show("inspect", tzInspect.memory);
bullets(tzInspect.ledger.map((l) => `ledger #${l.id} ${l.event} ${JSON.stringify(l.payload)}`));

// This week the legacy API question came up repeatedly. Those reads count as
// usage, which is the signal utility-based retention uses.
for (let i = 0; i < 6; i++) {
  await lm.recall({ query: "legacy v1 API integration", scope: { userId: "usr_42" }, k: 1 });
}
await lm.remember({
  content: "Customer asked for a quarterly billing cycle.",
  kind: "semantic",
  scope: { userId: "usr_42" },
  source: { kind: "chat" },
});

section("pack under a token budget (manifest)");
const packed = await lm.pack({
  query: "How should Acme be invoiced, and what plan are they on?",
  scope: { userId: "usr_42" },
  budgetTokens: 90,
  placement: "sandwich",
  outputTokens: 200,
});
console.log(`  context (${packed.tokens} tokens):`);
for (const line of packed.context.split("\n")) console.log(`    ${line}`);
bullets(formatManifest(packed.manifest));

section("retention simulation: utility vs FIFO (capacity 3)");
for (const policy of ["utility", "fifo"] as const) {
  const report = await lm.simulateRetention({ capacity: 3, policy });
  bullets(formatSimulation(report));
}

lm.close();
demo.cleanup();
console.log("\nsupport-agent done.");
