// MCP tool definitions and dispatch for the Lumind memory tools.
// Tool failures are returned as MCP tool results with isError: true (per the
// MCP spec), not as JSON-RPC errors.

import { LumindError, diffManifests, formatManifest, type LumindClient, type ForgetOptions, type MemoryKind, type Placement, type ReviewAction, type ReviewStatus, type Scope } from "../../sdk/src/index.ts";

export type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const scopeSchema = {
  type: "object",
  description: "Scope selector (userId, agentId, sessionId, orgId, namespace)",
  properties: {
    userId: { type: "string" },
    agentId: { type: "string" },
    sessionId: { type: "string" },
    orgId: { type: "string" },
    namespace: { type: "string" },
  },
  additionalProperties: false,
};

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "memory_remember",
    description: "Store a memory. Dedupe and contradiction checks run on write; contradictions are flagged for review, never auto-deleted.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "The memory text" },
        kind: { type: "string", enum: ["episodic", "semantic", "procedural", "working"] },
        scope: scopeSchema,
        source: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["chat", "document", "tool", "import"] },
            uri: { type: "string" },
            trust: { type: "string", enum: ["trusted", "untrusted"] },
          },
        },
        importance: { type: "number", minimum: 0, maximum: 1 },
        metadata: { type: "object" },
        validAt: { type: "string", description: "ISO-8601 event time" },
        legalHold: { type: "boolean" },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_recall",
    description: "Rank memories for a query. Raw hits: no packing, no contradiction suppression.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        scope: scopeSchema,
        k: { type: "integer", minimum: 1, maximum: 100 },
        kinds: { type: "array", items: { type: "string", enum: ["episodic", "semantic", "procedural", "working"] } },
        includeNonActive: { type: "boolean" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_pack",
    description: "Compile a token-budgeted context with a manifest: quotas, placement, contradiction suppression, tokens and prompt-cache-aware cost.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        budgetTokens: { type: "integer", minimum: 8 },
        scope: scopeSchema,
        placement: { type: "string", enum: ["relevance", "start", "end", "sandwich"] },
        suppressContradictions: { type: "boolean" },
        k: { type: "integer", minimum: 1, maximum: 500 },
        outputTokens: { type: "integer", minimum: 0 },
      },
      required: ["query", "budgetTokens"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_forget",
    description: "Forget a memory by id. Refused under legal hold. Soft keeps the row for audit; hard redacts the content.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        reason: { type: "string" },
        mode: { type: "string", enum: ["soft", "hard"] },
      },
      required: ["id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_inspect",
    description: "Provenance for one memory: versions, contradiction edges, retrieval history, reviews and ledger events.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_review_list",
    description: "List review items (duplicates, contradictions, stale, PII), newest first. Use with memory_review_resolve to work the review queue.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "resolved"] },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_review_resolve",
    description: "Resolve a review item: keep both memories, forget, supersede, or redact the reviewed memory. A reason is required and recorded. Never auto-invalidates.",
    inputSchema: {
      type: "object",
      properties: {
        reviewId: { type: "string", description: "Review id, e.g. rev_1" },
        action: { type: "string", enum: ["keep", "forget", "supersede", "redact"] },
        reason: { type: "string", description: "Why this resolution (recorded in the ledger)" },
      },
      required: ["reviewId", "action", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_health",
    description: "Health snapshot: totals by status, open duplicate/contradiction reviews, sensitive memories, and the mean-quality score for a scope.",
    inputSchema: {
      type: "object",
      properties: { scope: scopeSchema },
      additionalProperties: false,
    },
  },
  {
    name: "memory_simulate_retention",
    description: "Read-only retention what-if: what a capacity limit would keep or forget under the utility or FIFO policy. Never deletes anything.",
    inputSchema: {
      type: "object",
      properties: {
        capacity: { type: "integer", minimum: 0 },
        policy: { type: "string", enum: ["utility", "fifo"] },
        halfLifeDays: { type: "number", minimum: 0 },
      },
      required: ["capacity"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_ledger",
    description: "Read the append-only ledger in insertion order. Filter to one entity id or poll with afterId.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        entityId: { type: "string" },
        afterId: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_manifest_list",
    description: "List stored pack manifests (newest first). Each entry shows requestId, query, tokens, cost and the full manifest receipt.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 200 } },
      additionalProperties: false,
    },
  },
  {
    name: "memory_manifest_get",
    description: "Fetch one stored pack manifest by requestId and return it with a formatted explanation (why items were included/excluded).",
    inputSchema: {
      type: "object",
      properties: { requestId: { type: "string", description: "Manifest request id, e.g. req_..." } },
      required: ["requestId"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_manifest_diff",
    description: "Compare two stored pack manifests (by requestId): added/removed/kept items and token/cost deltas. Use to explain what changed between two packs.",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "string", description: "Base manifest requestId" },
        b: { type: "string", description: "Compared manifest requestId" },
      },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_audit_bundle",
    description: "Build an audit bundle for a scope (or the whole store): health, memories, open reviews, recent manifests and a ledger tail. JSON-serializable evidence for review/compliance.",
    inputSchema: {
      type: "object",
      properties: {
        scope: scopeSchema,
        limitManifests: { type: "integer", minimum: 1, maximum: 200 },
        limitLedger: { type: "integer", minimum: 1, maximum: 1000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_projection_verify",
    description: "Compare the configured adapter projection against the ledger (source of truth). Reports missing/mismatched/extra entries. Read-only; requires an adapter.",
    inputSchema: {
      type: "object",
      properties: { scope: scopeSchema },
      additionalProperties: false,
    },
  },
  {
    name: "memory_projection_reindex",
    description: "Rebuild the adapter projection from the ledger (source of truth). Non-forgotten memories are written; forgotten/missing extras pruned. Use after adapter drift. Requires an adapter.",
    inputSchema: {
      type: "object",
      properties: {
        scope: scopeSchema,
        dryRun: { type: "boolean" },
        prune: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
];

type Args = Record<string, unknown>;

function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new LumindError("invalid_request", `${key} must be a non-empty string`);
  }
  return value;
}

export type ToolResult = { text: string; isError: boolean };

export async function callTool(lm: LumindClient, name: string, args: Args): Promise<ToolResult> {
  try {
    if (name === "memory_remember") {
      const result = await lm.remember({
        content: requireString(args, "content"),
        kind: args.kind as MemoryKind | undefined,
        scope: args.scope as Scope | undefined,
        source: args.source as { kind: "chat" | "document" | "tool" | "import"; uri?: string; trust?: "trusted" | "untrusted" } | undefined,
        importance: args.importance as number | undefined,
        metadata: args.metadata as Record<string, unknown> | undefined,
        validAt: args.validAt as string | undefined,
        legalHold: args.legalHold as boolean | undefined,
      });
      return { text: JSON.stringify(result, null, 2), isError: false };
    }
    if (name === "memory_recall") {
      const hits = await lm.recall({
        query: requireString(args, "query"),
        scope: args.scope as Scope | undefined,
        k: args.k as number | undefined,
        kinds: args.kinds as MemoryKind[] | undefined,
        includeNonActive: args.includeNonActive as boolean | undefined,
      });
      return { text: JSON.stringify(hits, null, 2), isError: false };
    }
    if (name === "memory_pack") {
      if (typeof args.budgetTokens !== "number") throw new LumindError("invalid_request", "budgetTokens must be a number");
      const packed = await lm.pack({
        query: requireString(args, "query"),
        budgetTokens: args.budgetTokens,
        scope: args.scope as Scope | undefined,
        placement: args.placement as Placement | undefined,
        suppressContradictions: args.suppressContradictions as boolean | undefined,
        k: args.k as number | undefined,
        outputTokens: args.outputTokens as number | undefined,
      });
      return { text: JSON.stringify(packed, null, 2), isError: false };
    }
    if (name === "memory_forget") {
      const opts: ForgetOptions = { reason: requireString(args, "reason"), mode: args.mode as "soft" | "hard" | undefined };
      await lm.forget(requireString(args, "id"), opts);
      return { text: JSON.stringify({ ok: true, id: args.id }), isError: false };
    }
    if (name === "memory_inspect") {
      const report = await lm.inspect(requireString(args, "id"));
      return { text: JSON.stringify(report, null, 2), isError: false };
    }
    if (name === "memory_review_list") {
      const items = await lm.review({
        status: args.status as ReviewStatus | undefined,
        limit: args.limit as number | undefined,
      });
      return { text: JSON.stringify(items, null, 2), isError: false };
    }
    if (name === "memory_review_resolve") {
      const action = args.action;
      if (action !== "keep" && action !== "forget" && action !== "supersede" && action !== "redact") {
        throw new LumindError("invalid_request", "action must be one of keep, forget, supersede, redact");
      }
      const memory = await lm.resolveReview(requireString(args, "reviewId"), action as ReviewAction, {
        reason: requireString(args, "reason"),
      });
      return { text: JSON.stringify(memory, null, 2), isError: false };
    }
    if (name === "memory_health") {
      const report = await lm.health(args.scope as Scope | undefined);
      return { text: JSON.stringify(report, null, 2), isError: false };
    }
    if (name === "memory_simulate_retention") {
      if (typeof args.capacity !== "number") throw new LumindError("invalid_request", "capacity must be a number");
      const report = await lm.simulateRetention({
        capacity: args.capacity,
        policy: args.policy as "utility" | "fifo" | undefined,
        halfLifeDays: args.halfLifeDays as number | undefined,
      });
      return { text: JSON.stringify(report, null, 2), isError: false };
    }
    if (name === "memory_ledger") {
      const events = await lm.ledger({
        limit: args.limit as number | undefined,
        entityId: args.entityId as string | undefined,
        afterId: args.afterId as number | undefined,
      });
      return { text: JSON.stringify(events, null, 2), isError: false };
    }
    if (name === "memory_manifest_list") {
      const manifests = await lm.listManifests({ limit: args.limit as number | undefined });
      return { text: JSON.stringify(manifests, null, 2), isError: false };
    }
    if (name === "memory_manifest_get") {
      const manifest = await lm.getManifest(requireString(args, "requestId"));
      if (!manifest) throw new LumindError("not_found", `manifest ${requireString(args, "requestId")} not found`);
      return { text: JSON.stringify({ manifest, explanation: formatManifest(manifest) }, null, 2), isError: false };
    }
    if (name === "memory_manifest_diff") {
      const a = await lm.getManifest(requireString(args, "a"));
      if (!a) throw new LumindError("not_found", `manifest ${requireString(args, "a")} not found`);
      const b = await lm.getManifest(requireString(args, "b"));
      if (!b) throw new LumindError("not_found", `manifest ${requireString(args, "b")} not found`);
      return { text: JSON.stringify(diffManifests(a, b), null, 2), isError: false };
    }
    if (name === "memory_audit_bundle") {
      const bundle = await lm.auditBundle({
        scope: args.scope as Scope | undefined,
        limitManifests: args.limitManifests as number | undefined,
        limitLedger: args.limitLedger as number | undefined,
      });
      return { text: JSON.stringify(bundle, null, 2), isError: false };
    }
    if (name === "memory_projection_verify") {
      const report = await lm.verifyProjection({ scope: args.scope as Scope | undefined });
      return { text: JSON.stringify(report, null, 2), isError: false };
    }
    if (name === "memory_projection_reindex") {
      const report = await lm.reindexAdapter({
        scope: args.scope as Scope | undefined,
        dryRun: args.dryRun as boolean | undefined,
        prune: args.prune as boolean | undefined,
      });
      return { text: JSON.stringify(report, null, 2), isError: false };
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (err) {
    if (err instanceof LumindError) {
      return { text: `${err.code}: ${err.message}`, isError: true };
    }
    return { text: `internal: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}
