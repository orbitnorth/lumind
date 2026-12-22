// Three scripted agent journeys for the inspector. Every step is a real SDK
// call against the demo ledger - the log reports what actually happened,
// including duplicates and "nothing to do" outcomes on repeat runs.

import type { LumindClient, PackedContext } from "../../packages/sdk/src/index.ts";
import { DEMO_SCOPES } from "./seed.ts";

export const SCENARIOS = [
  { name: "support", title: "Support agent", blurb: "Customer prefs, a contradiction resolved, a forget, a budgeted pack." },
  { name: "coding", title: "Coding agent", blurb: "Failure → fix → procedure → recall when the error returns." },
  { name: "research", title: "Research agent", blurb: "Sourced findings, dedupe review, newer-source suppression." },
] as const;

export type ScenarioName = (typeof SCENARIOS)[number]["name"];

export type ScenarioStep = { title: string; detail: string; tone: "info" | "ok" | "warn" };
export type ScenarioResult = {
  name: ScenarioName;
  title: string;
  steps: ScenarioStep[];
  pack: PackedContext | null;
};

export function isScenarioName(name: string): name is ScenarioName {
  return SCENARIOS.some((s) => s.name === name);
}

export async function runScenario(lm: LumindClient, name: ScenarioName): Promise<ScenarioResult> {
  const meta = SCENARIOS.find((s) => s.name === name)!;
  const steps: ScenarioStep[] = [];
  let pack: PackedContext | null = null;

  if (name === "support") {
    const scope = DEMO_SCOPES.support;
    const hits = await lm.recall({ query: "invoice delivery preference", scope, k: 3 });
    steps.push({
      title: "Recall before replying",
      detail: hits.length
        ? hits.map((h) => `${h.memory.id}  ${h.memory.content}  (${h.score.toFixed(2)})`).join("\n")
        : "no hits in this scope",
      tone: "info",
    });

    const baseline = await lm.remember({
      content: "Customer prefers invoices by email.",
      kind: "semantic",
      scope,
      source: { kind: "chat", trust: "trusted" },
    });
    steps.push({
      title: "Baseline preference",
      detail: baseline.duplicateOf ? `${baseline.memory.id} already active` : `${baseline.memory.id} stored: invoices by email`,
      tone: "info",
    });

    const slack = await lm.remember({
      content: "Customer prefers invoices by Slack.",
      kind: "semantic",
      scope,
      source: { kind: "chat", trust: "trusted" },
    });
    if (slack.duplicateOf) {
      steps.push({ title: "Customer switched to Slack", detail: `already remembered as ${slack.memory.id}; nothing written`, tone: "info" });
    } else if (slack.contradictions.length > 0) {
      steps.push({
        title: "Contradiction flagged (heuristic)",
        detail: slack.contradictions.map((c) => `${c.memoryId} vs newer ${c.newerId} - ${c.reason}`).join("\n"),
        tone: "warn",
      });
    } else {
      steps.push({ title: "Customer switched to Slack", detail: `stored as ${slack.memory.id}; no contradiction flagged`, tone: "ok" });
    }

    const open = await lm.review({ status: "open", limit: 50 });
    const conflict = open.find((r) => r.kind === "contradiction" && (r.relatedId === slack.memory.id || r.memoryId === slack.memory.id));
    if (conflict) {
      const resolved = await lm.resolveReview(conflict.id, "supersede", { reason: "customer confirmed the Slack switch" });
      steps.push({ title: "Review resolved", detail: `${conflict.id}: ${resolved.id} is now ${resolved.status}`, tone: "ok" });
    } else {
      steps.push({ title: "Review queue", detail: "no open contradiction for this pair (already resolved or not detected)", tone: "info" });
    }

    const temp = await lm.remember({
      content: "Customer asked to rotate their API key.",
      kind: "episodic",
      scope,
      source: { kind: "tool", uri: "support-console" },
    });
    await lm.forget(temp.memory.id, { reason: "one-time operational note, deleted after the rotation" });
    steps.push({ title: "Forget on request", detail: `${temp.memory.id} written then forgotten (soft); it no longer appears in reads`, tone: "ok" });

    pack = await lm.pack({
      query: "How should Acme be invoiced, and what plan are they on?",
      scope,
      budgetTokens: 500,
      placement: "sandwich",
      outputTokens: 200,
    });
    steps.push({
      title: "Pack under budget",
      detail: `${pack.tokens}/${pack.manifest.budget} tokens, ${pack.items.length} included, ${pack.manifest.excluded.length} excluded, cost $${pack.costUsd.toFixed(6)}`,
      tone: "ok",
    });
  }

  if (name === "coding") {
    const scope = DEMO_SCOPES.coding;
    const writes = [
      { content: "Test auth.spec.ts failed: Cannot find module 'jsonwebtoken'.", kind: "episodic" as const },
      { content: "Fix worked: pnpm add jsonwebtoken resolved Cannot find module 'jsonwebtoken'.", kind: "episodic" as const },
      { content: "Verified: auth.spec.ts passes after adding jsonwebtoken.", kind: "episodic" as const },
      { content: "Procedure: on Cannot find module '<pkg>', run pnpm add <pkg> and rerun the test.", kind: "procedural" as const },
    ];
    let fresh = 0;
    const ids: string[] = [];
    for (const write of writes) {
      const r = await lm.remember({ ...write, scope, source: { kind: "tool", uri: "test-runner" } });
      ids.push(r.memory.id);
      if (!r.duplicateOf) fresh++;
    }
    steps.push({
      title: "Record the episode and the procedure",
      detail: `${fresh} new of ${writes.length} writes (exact duplicates are idempotent)\n${ids.join(", ")}`,
      tone: "ok",
    });

    const hits = await lm.recall({ query: "Cannot find module jsonwebtoken", scope, k: 5 });
    steps.push({
      title: "Same error reappears - recall first",
      detail: hits.map((h) => `${h.memory.id} [${h.memory.kind}] ${h.score.toFixed(3)}  ${h.memory.content}`).join("\n"),
      tone: "info",
    });

    pack = await lm.pack({
      query: "Cannot find module jsonwebtoken",
      scope,
      budgetTokens: 1000,
      placement: "sandwich",
      outputTokens: 300,
    });
    const procedure = pack.items.find((i) => i.memoryId === ids[3]);
    steps.push({
      title: "Pack for the next action",
      detail: `${pack.tokens}/${pack.manifest.budget} tokens; procedure ${procedure ? `included at position ${procedure.position}` : "not included"}; ${pack.manifest.excluded.length} excluded`,
      tone: procedure ? "ok" : "warn",
    });
  }

  if (name === "research") {
    const scope = DEMO_SCOPES.research;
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
    steps.push({
      title: "Newer source arrives",
      detail:
        newer.duplicateOf
          ? `already stored as ${newer.memory.id}`
          : `${newer.memory.id} flagged ${newer.contradictions.length} contradiction candidate(s) against older memories`,
      tone: newer.duplicateOf ? "info" : "warn",
    });

    const dupNote = await lm.remember({
      content: "Benchmark X follow-up (2026): after removing leaked queries, HNSW recall@10 is 0.88.",
      kind: "semantic",
      scope,
      source: { kind: "document", uri: "benchmark-x-2026-notes.md", trust: "trusted" },
    });
    const dupReview = dupNote.reviewItems.find((r) => r.kind === "duplicate");
    steps.push({
      title: "Near-duplicate note",
      detail: dupReview
        ? `${dupNote.memory.id} stored; review ${dupReview.id} opened (${dupReview.reason}). Nothing was merged.`
        : `stored as ${dupNote.memory.id}; no duplicate review this run`,
      tone: dupReview ? "warn" : "info",
    });

    const open = await lm.review({ status: "open", limit: 100 });
    steps.push({
      title: "Review queue",
      detail: `${open.filter((r) => r.kind === "contradiction").length} contradiction, ${open.filter((r) => r.kind === "duplicate").length} duplicate item(s) open - all heuristic, none auto-applied`,
      tone: "info",
    });

    pack = await lm.pack({
      query: "HNSW recall@10 benchmark",
      scope,
      budgetTokens: 1000,
      placement: "sandwich",
      outputTokens: 300,
    });
    const suppressed = pack.manifest.excluded.filter((e) => e.reason === "contradiction");
    steps.push({
      title: "Pack suppresses conflicts",
      detail: `${pack.tokens}/${pack.manifest.budget} tokens; ${suppressed.length} item(s) suppressed by newer sources\n${suppressed.map((e) => `${e.memoryId}: ${e.detail}`).join("\n")}`,
      tone: "ok",
    });

    const info = await lm.inspect(older.memory.id);
    steps.push({
      title: "Nothing was deleted",
      detail: `${info.memory.id} is still ${info.memory.status}; edges: ${info.edges.map((e) => `${e.relation}->${e.memoryId}`).join(", ") || "none"}`,
      tone: "ok",
    });
  }

  return { name, title: meta.title, steps, pack };
}
