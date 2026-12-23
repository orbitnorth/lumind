// Research agent: findings with sources, near-duplicate review, and
// contradiction suppression at pack time.
//
// Key point: the older finding is NOT deleted. It stays active in the ledger;
// the packer simply prefers the newer source in the context and says why in
// the manifest. Review items record the conflict for a human.
//
// Run: node examples/research-agent/index.ts

import { createLumind, formatManifest } from "../../packages/sdk/src/index.ts";
import { bullets, demoDatabase, describeRuntime, section } from "../lib/demo.ts";

const demo = demoDatabase("research");
const dbPath = demo.dbPath;
console.log(`research-agent db: ${dbPath}`);
const lm = createLumind({ dbPath });
const scope = { agentId: "researcher", namespace: "rag-benchmarks" };

section("store findings with sources");
describeRuntime(lm);
const a1 = await lm.remember({
  content: "Paper A (2024): HNSW recall@10 is 0.95 on the 1M-vector benchmark.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "paper-a.pdf", trust: "trusted" },
});
const a1dup = await lm.remember({
  content: "Paper A (2024): on the 1M-vector benchmark, HNSW recall@10 is 0.95.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "paper-a-notes.md", trust: "trusted" },
});
const vendor = await lm.remember({
  content: "Vendor blog: our index achieves recall@10 of 0.95 at a million embeddings.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "vendor.example/blog", trust: "untrusted" },
});
const older = await lm.remember({
  content: "Benchmark X (2024): HNSW recall@10 is 0.95 after tuning.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "benchmark-x-2024", trust: "trusted" },
});
const newer = await lm.remember({
  content: "Benchmark X follow-up (2026): HNSW recall@10 drops to 0.88 once the leaked queries are removed.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "benchmark-x-2026", trust: "trusted" },
});
const latencyOld = await lm.remember({
  content: "Paper A: median p95 latency is 120 ms at 1M vectors.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "paper-a.pdf", trust: "trusted" },
});
const latencyNew = await lm.remember({
  content: "Follow-up (2026): the 120 ms figure was cold-cache; median p95 latency is 40 ms warm.",
  kind: "semantic",
  scope,
  source: { kind: "document", uri: "paper-a-errata.pdf", trust: "trusted" },
});

bullets([
  `a1          ${a1.memory.id}`,
  `a1 notes    ${a1dup.memory.id}  review items: ${a1dup.reviewItems.length}`,
  `vendor      ${vendor.memory.id}  review items: ${vendor.reviewItems.length}`,
  `older       ${older.memory.id}`,
  `newer       ${newer.memory.id}  contradiction flags: ${newer.contradictions.length}`,
  `latency old ${latencyOld.memory.id}`,
  `latency new ${latencyNew.memory.id}  contradiction flags: ${latencyNew.contradictions.length}`,
]);

section("review queue (nothing is auto-merged or auto-deleted)");
const reviews = await lm.review();
bullets(reviews.map((r) => `${r.id} [${r.kind}] ${r.status} proposed=${r.proposedAction}  ${r.reason}`));

section("both conflicting findings are still active in the ledger");
for (const id of [older.memory.id, newer.memory.id]) {
  const info = await lm.inspect(id);
  console.log(`  ${info.memory.id} status=${info.memory.status} edges=${info.edges.map((e) => `${e.relation}->${e.memoryId}`).join(", ") || "none"}`);
}

section("pack: contradiction suppression in the manifest");
const packed = await lm.pack({
  query: "HNSW recall@10 benchmark",
  scope,
  budgetTokens: 80,
  placement: "sandwich",
  outputTokens: 300,
});
console.log(`  context (${packed.tokens} tokens):`);
for (const line of packed.context.split("\n")) console.log(`    ${line}`);
bullets(formatManifest(packed.manifest));

section("recall still sees both (raw ranking has no suppression)");
const hits = await lm.recall({ query: "HNSW recall@10 benchmark", scope, k: 5 });
bullets(hits.map((h) => `${h.memory.id} score=${h.score.toFixed(3)}  ${h.memory.content}`));

lm.close();
demo.cleanup();
console.log("\nresearch-agent done.");
