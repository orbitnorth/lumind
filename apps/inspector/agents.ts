// The three demo agents shown by the inspector. One definition drives the
// seed data, the scenarios and the /api/agents payload.

import type { Scope } from "../../packages/sdk/src/index.ts";

export type AgentName = "support" | "coding" | "research";

export type AgentDef = {
  name: AgentName;
  title: string;
  blurb: string;
  description: string;
  scope: Scope;
};

export const AGENTS: AgentDef[] = [
  {
    name: "support",
    title: "Support agent",
    blurb: "Customer preferences, contradictions and forgets.",
    description:
      "Handles Acme Corp customer conversations. Remembers preferences across sessions, flags when a newer statement contradicts an older one, resolves it through review, and forgets on request.",
    scope: { userId: "usr_42", orgId: "acme" },
  },
  {
    name: "coding",
    title: "Coding agent",
    blurb: "Failures, fixes and reusable procedures.",
    description:
      "Debugs a repository. Records failed tests, the fix that worked and a verification, distils a procedure, and recalls it when the same error reappears in another suite.",
    scope: { agentId: "coder" },
  },
  {
    name: "research",
    title: "Research agent",
    blurb: "Sourced findings, dedupe and newer-source suppression.",
    description:
      "Tracks RAG benchmark findings with sources. Near-duplicates go to review, and a newer source suppresses an older one in the packed context without deleting it from the ledger.",
    scope: { agentId: "researcher", namespace: "rag-benchmarks" },
  },
];

export function agentByName(name: string): AgentDef | undefined {
  return AGENTS.find((a) => a.name === name);
}

export function isAgentName(name: string): name is AgentName {
  return AGENTS.some((a) => a.name === name);
}
