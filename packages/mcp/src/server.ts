#!/usr/bin/env node
// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0).
//
// No MCP SDK is installed, so this implements the small part of the protocol
// the tools need: initialize, ping, tools/list, tools/call, and notifications.
// stdout is the protocol channel; all logging goes to stderr.
//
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

const SERVER_INFO = { name: "lumind-mcp", version: "0.1.0" };

type JsonRpcId = string | number | null;

type Request = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

function reply(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function ok(id: JsonRpcId, result: unknown): void {
  reply({ jsonrpc: "2.0", id, result });
}

function fail(id: JsonRpcId, code: number, message: string, data?: unknown): void {
  reply({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

async function handle(request: Request): Promise<void> {
  const isNotification = request.id === undefined;
  const id = request.id ?? null;

  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    if (!isNotification) fail(id, -32600, "invalid JSON-RPC request");
    return;
  }

  switch (request.method) {
    case "initialize": {
      const requested = request.params?.protocolVersion;
      ok(id, {
        protocolVersion: typeof requested === "string" ? requested : "2025-06-18",
        capabilities: { tools: {} },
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
