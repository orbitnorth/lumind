import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../packages/mcp/src/server.ts", import.meta.url));

type RpcMessage = {
  jsonrpc?: string;
  id?: number | null;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name: string; version: string };
    tools?: { name: string }[];
    content?: { type: string; text: string }[];
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

test("mcp: stdio JSON-RPC round trip with all five memory tools", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-mcp-test-"));
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, LUMIND_DB_PATH: join(dir, "mcp.db") },
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const pending = new Map<number, { resolve: (m: RpcMessage) => void; reject: (e: Error) => void }>();
  const rl = createInterface({ input: child.stdout! });
  rl.on("line", (line) => {
    const message = JSON.parse(line) as RpcMessage;
    if (typeof message.id === "number") {
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  });
  child.on("exit", () => {
    for (const [, waiter] of pending) waiter.reject(new Error(`server exited early. stderr: ${stderr}`));
    pending.clear();
  });

  let nextId = 1;
  function request(method: string, params?: unknown): Promise<RpcMessage> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}. stderr: ${stderr}`));
      }, 8000);
      timer.unref();
      pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  try {
    const init = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "lumind-test", version: "0.0.0" },
    });
    assert.equal(init.result?.serverInfo?.name, "lumind-mcp");
    assert.equal(init.result?.protocolVersion, "2025-06-18");

    const list = await request("tools/list");
    assert.deepEqual(
      list.result?.tools?.map((t) => t.name).sort(),
      ["memory_forget", "memory_inspect", "memory_pack", "memory_recall", "memory_remember"],
    );

    const remembered = await request("tools/call", {
      name: "memory_remember",
      arguments: { content: "Deploys happen on Tuesdays.", scope: { agentId: "ops" }, kind: "semantic" },
    });
    assert.equal(remembered.result?.isError, undefined);
    const memory = JSON.parse(remembered.result?.content?.[0]?.text ?? "{}") as { memory: { id: string; status: string } };
    assert.equal(memory.memory.status, "active");

    const recalled = await request("tools/call", {
      name: "memory_recall",
      arguments: { query: "deploy schedule", scope: { agentId: "ops" } },
    });
    const hits = JSON.parse(recalled.result?.content?.[0]?.text ?? "[]") as { memory: { content: string } }[];
    assert.ok(hits.some((h) => h.memory.content === "Deploys happen on Tuesdays."));

    const packed = await request("tools/call", {
      name: "memory_pack",
      arguments: { query: "deploy schedule", budgetTokens: 60, scope: { agentId: "ops" } },
    });
    const pack = JSON.parse(packed.result?.content?.[0]?.text ?? "{}") as {
      context: string;
      manifest: { used: number; budget: number; items: unknown[] };
    };
    assert.ok(pack.context.includes("Tuesdays"));
    assert.ok(pack.manifest.used <= pack.manifest.budget);

    const inspected = await request("tools/call", { name: "memory_inspect", arguments: { id: memory.memory.id } });
    const report = JSON.parse(inspected.result?.content?.[0]?.text ?? "{}") as { memory: { id: string }; versions: unknown[] };
    assert.equal(report.memory.id, memory.memory.id);
    assert.ok(report.versions.length >= 1);

    const forgot = await request("tools/call", {
      name: "memory_forget",
      arguments: { id: memory.memory.id, reason: "mcp test cleanup" },
    });
    assert.equal(forgot.result?.isError, undefined);

    const after = await request("tools/call", {
      name: "memory_recall",
      arguments: { query: "deploy schedule", scope: { agentId: "ops" } },
    });
    assert.deepEqual(JSON.parse(after.result?.content?.[0]?.text ?? "[]"), []);

    const bad = await request("tools/call", { name: "memory_inspect", arguments: { id: "mem_missing" } });
    assert.equal(bad.result?.isError, true);
    assert.match(bad.result?.content?.[0]?.text ?? "", /not_found/);

    const unknown = await request("tools/call", { name: "memory_nope", arguments: {} });
    assert.equal(unknown.result?.isError, true);
  } finally {
    child.stdin.end();
    await once(child, "exit");
    rl.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
