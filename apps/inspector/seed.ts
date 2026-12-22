// Demo seed for the web inspector. Written through the real SDK, so the ledger,
// reviews and contradiction edges are genuine - not fixtures in the UI.

import type { LumindClient, RememberInput } from "../../packages/sdk/src/index.ts";
import { agentByName } from "./agents.ts";

// Scope per demo agent, derived from the single agent catalogue.
export const DEMO_SCOPES = {
  support: agentByName("support")!.scope,
  coding: agentByName("coding")!.scope,
  research: agentByName("research")!.scope,
};

const SEEDS: RememberInput[] = [
  // Support customer
  {
    content: "Acme Corp: Enterprise plan.",
    kind: "semantic",
    scope: DEMO_SCOPES.support,
    source: { kind: "chat", trust: "trusted" },
    importance: 0.9,
    metadata: { pin: true },
  },
  {
    content: "Customer prefers invoices by email.",
    kind: "semantic",
    scope: DEMO_SCOPES.support,
    source: { kind: "chat", trust: "trusted" },
  },
  {
    content: "Customer contact email is jane@acme.example.",
    kind: "semantic",
    scope: DEMO_SCOPES.support,
    source: { kind: "chat" },
  },
  {
    content: "Customer's timezone is Europe/Berlin.",
    kind: "semantic",
    scope: DEMO_SCOPES.support,
    source: { kind: "chat" },
  },

  // Coding agent
  {
    content: "Procedure: on Cannot find module '<pkg>', run pnpm add <pkg> and rerun the test.",
    kind: "procedural",
    scope: DEMO_SCOPES.coding,
    source: { kind: "chat", trust: "trusted" },
    importance: 0.9,
  },
  {
    content: "Test auth.spec.ts failed: Cannot find module 'jsonwebtoken'.",
    kind: "episodic",
    scope: DEMO_SCOPES.coding,
    source: { kind: "tool", uri: "test-runner" },
  },
  {
    content: "Fix worked: pnpm add jsonwebtoken resolved Cannot find module 'jsonwebtoken'.",
    kind: "episodic",
    scope: DEMO_SCOPES.coding,
    source: { kind: "tool", uri: "shell" },
  },
  {
    content: "Repo uses pnpm workspaces; run tests with pnpm test.",
    kind: "semantic",
    scope: DEMO_SCOPES.coding,
    source: { kind: "document", uri: "CONTRIBUTING.md" },
  },

  // Research agent - the 2024 benchmark is written before its 2026 follow-up,
  // so the follow-up flags the contradiction on write.
  {
    content: "Paper A (2024): HNSW recall@10 is 0.95 on the 1M-vector benchmark.",
    kind: "semantic",
    scope: DEMO_SCOPES.research,
    source: { kind: "document", uri: "paper-a.pdf", trust: "trusted" },
  },
  {
    content: "Benchmark X (2024): HNSW recall@10 is 0.95 after tuning.",
    kind: "semantic",
    scope: DEMO_SCOPES.research,
    source: { kind: "document", uri: "benchmark-x-2024", trust: "trusted" },
  },
  {
    content: "Benchmark X follow-up (2026): HNSW recall@10 drops to 0.88 once the leaked queries are removed.",
    kind: "semantic",
    scope: DEMO_SCOPES.research,
    source: { kind: "document", uri: "benchmark-x-2026", trust: "trusted" },
  },
  {
    content: "Paper A: median p95 latency is 120 ms at 1M vectors.",
    kind: "semantic",
    scope: DEMO_SCOPES.research,
    source: { kind: "document", uri: "paper-a.pdf", trust: "trusted" },
  },
];

export type SeedResult = { seeded: boolean; count: number };

export async function seedDemo(lm: LumindClient): Promise<SeedResult> {
  const existing = await lm.list({ limit: 1 });
  if (existing.length > 0) return { seeded: false, count: 0 };
  for (const seed of SEEDS) await lm.remember(seed);
  return { seeded: true, count: SEEDS.length };
}
