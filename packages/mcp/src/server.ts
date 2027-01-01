#!/usr/bin/env node
// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0).
//
// No MCP SDK is installed, so this implements the small part of the protocol
// the tools need: initialize, ping, tools, prompts, resources, notifications.
// stdout is the protocol channel; all logging goes to stderr.
//
// Optional auth: set LUMIND_MCP_API_KEY; then every request must carry
// "auth":"<token>" in its params (or top-level auth).
// Run: node packages/mcp/src/server.ts --db ./memory.db
//   or: LUMIND_DB_PATH=./memory.db node packages/mcp/src/server.ts

import { createInterface } from "node:readline";
import { createLumind } from "../../sdk/src/index.ts";
import { TOOL_DEFS, callTool } from "./tools.ts";

const argv = process.argv.slice(2);
const dbFlag = argv.indexOf("--db");
const dbPath =
  (dbFlag >= 0 ? argv[dbFlag + 1] : undefined) ?? process.env.LUMIND_DB_PATH ?? ":memory:";
const lm = createLumind({ dbPath });
const embedding = lm.embeddingInfo();
const tokens = lm.tokenizerInfo();
process.stderr.write(
  `lumind-mcp ready (db: ${dbPath}; embedding ${embedding.provider}:${embedding.modelId} ${embedding.dimensions}d; tokens ${tokens.exact ? "exact" : "estimate"}:${tokens.id})\n`,
);

const SERVER_INFO = { name: "lumind-mcp", version: "1.1.1" };

type JsonRpcId = string | number | null;

type Request = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  auth?: string;
};

function reply(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function ok(id: JsonRpcId, result: unknown): void {
  reply({ jsonrpc: "2.0", id, result });
}

type PromptArgument = { name: string; description?: string; required?: boolean };

const PROMPT_DEFS: { name: string; description: string; arguments: PromptArgument[] }[] = [
  {
    name: "memory_pack",
    description: "Compile a token-budgeted context pack for a query.",
    arguments: [
      { name: "query", description: "The question or task the context is for", required: true },
      { name: "budgetTokens", description: "Token budget for the packed context", required: true },
      { name: "scope", description: "Optional scope selector as JSON (userId, agentId, ...)" },
    ],
  },
  {
    name: "memory_review",
    description: "Summarize the open memory review queue for a human decision.",
    arguments: [{ name: "status", description: "Review status to list: open (default) or resolved" }],
  },
];

function promptText(name: string, args: Record<string, unknown>): string | null {
  if (name === "memory_pack") {
    const query = typeof args.query === "string" ? args.query : "";
    const budget = typeof args.budgetTokens === "string" && args.budgetTokens.length > 0 ? args.budgetTokens : "400";
    const scope = typeof args.scope === "string" && args.scope.length > 0 ? args.scope : "{}";
    return [
      `Call the memory_pack tool with query ${JSON.stringify(query)} and budgetTokens ${budget} (scope ${scope}).`,
      "Then answer using the returned context, and cite the manifest items you relied on.",
    ].join("\n");
  }
  if (name === "memory_review") {
    const status = typeof args.status === "string" && args.status.length > 0 ? args.status : "open";
    return [
      `Call memory_review_list with status "${status}", then summarize each item grouped by kind`,
      "(duplicate, contradiction, stale, PII) with the related memory ids. Recommend an action per",
      "item (keep, forget, supersede, redact) but do not resolve anything without human confirmation.",
    ].join("\n");
  }
  return null;
}

const RESOURCE_DEFS: { uri: string; name: string; description: string; mimeType: string }[] = [
  {
    uri: "lumind://ledger",
    name: "Ledger",
    description: "The append-only ledger events (most recent 500, insertion order) as JSON.",
    mimeType: "application/json",
  },
  {
    uri: "lumind://health",
    name: "Health",
    description: "Health snapshot: totals by status, open reviews, sensitive memories, mean-quality score.",
    mimeType: "application/json",
  },
];

async function resourceText(uri: string): Promise<string | null> {
  if (uri === "lumind://ledger") {
    return JSON.stringify(await lm.ledger({ limit: 500 }), null, 2);
  }
  if (uri === "lumind://health") {
    return JSON.stringify(await lm.health(), null, 2);
  }
  return null;
}

function fail(id: JsonRpcId, code: number, message: string, data?: unknown): void {
  reply({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

const apiKey = process.env.LUMIND_MCP_API_KEY;

function isAuthorized(request: Request): boolean {
  if (!apiKey) return true;
  return request.auth === apiKey || (request.params as Record<string, unknown> | undefined)?.auth === apiKey;
}

async function handle(request: Request): Promise<void> {
  const isNotification = request.id === undefined;
  const id = request.id ?? null;

  if (!isAuthorized(request)) {
    if (!isNotification) fail(id, -32000, "unauthorized");
    return;
  }

  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    if (!isNotification) fail(id, -32600, "invalid JSON-RPC request");
    return;
  }

  switch (request.method) {
    case "initialize": {
      const requested = request.params?.protocolVersion;
      ok(id, {
        protocolVersion: typeof requested === "string" ? requested : "2025-06-18",
        capabilities: { tools: {}, prompts: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    case "ping":
      ok(id, {});
      return;
    case "tools/list":
      ok(id, { tools: TOOL_DEFS });
      return;
    case "tools/call": {
      const name = request.params?.name;
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof name !== "string") {
        fail(id, -32602, "tools/call requires a tool name");
        return;
      }
      const result = await callTool(lm, name, args);
      ok(id, {
        content: [{ type: "text", text: result.text }],
        ...(result.isError ? { isError: true } : {}),
      });
      return;
    }
    case "prompts/list":
      ok(id, { prompts: PROMPT_DEFS });
      return;
    case "prompts/get": {
      const name = request.params?.name;
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      const text = typeof name === "string" ? promptText(name, args) : null;
      if (text === null) {
        fail(id, -32602, `unknown prompt: ${String(name)}`);
        return;
      }
      const def = PROMPT_DEFS.find((p) => p.name === name);
      ok(id, {
        description: def?.description ?? "",
        messages: [{ role: "user", content: { type: "text", text } }],
      });
      return;
    }
    case "resources/list":
      ok(id, { resources: RESOURCE_DEFS });
      return;
    case "resources/read": {
      const uri = request.params?.uri;
      const text = typeof uri === "string" ? await resourceText(uri) : null;
      if (text === null) {
        fail(id, -32002, `resource not found: ${String(uri)}`);
        return;
      }
      ok(id, { contents: [{ uri, mimeType: "application/json", text }] });
      return;
    }
    // Notifications (initialized, cancelled, ...) need no response.
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    default:
      if (!isNotification) fail(id, -32601, `method not found: ${request.method}`);
  }
}

const rl = createInterface({ input: process.stdin });

// Preserve order: handle one message at a time even though tools are async.
let queue: Promise<void> = Promise.resolve();
rl.on("line", (line: string) => {
  queue = queue.then(async () => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      fail(null, -32700, "parse error");
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) await handle(message as Request);
  }).catch((err: unknown) => {
    process.stderr.write(`lumind-mcp internal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  });
});

rl.on("close", () => {
  lm.close();
  process.stderr.write("lumind-mcp stdin closed, database closed\n");
});

