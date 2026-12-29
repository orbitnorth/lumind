import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../packages/mcp/src/server.ts", import.meta.url));

type RpcMessage = {
  jsonrpc?: string;
  id?: number | null;
  result?: { serverInfo?: { name?: string } };
  error?: { code?: number; message?: string };
};

function send(child: ReturnType<typeof spawn>, message: unknown): Promise<RpcMessage> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        child.stdout?.off("data", onData);
        resolve(JSON.parse(line) as RpcMessage);
      }
    };
    child.stdout?.on("data", onData);
    child.stdin?.write(`${JSON.stringify(message)}\n`);
    setTimeout(() => reject(new Error(`timeout waiting for response; got: ${buf}`)), 8000).unref();
  });
}

test("mcp auth: LUMIND_MCP_API_KEY requires the token in params.auth", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-mcp-auth-"));
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, LUMIND_DB_PATH: join(dir, "mcp.db"), LUMIND_MCP_API_KEY: "secret" },
  });

  // Without auth: expect -32000 unauthorized.
  const unauth = await send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(unauth.error?.code, -32000);
  assert.equal(unauth.error?.message, "unauthorized");

  // With auth in params: expect a normal initialize result.
  const auth = await send(child, {
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { auth: "secret", protocolVersion: "2025-06-18", capabilities: {} },
  });
  assert.equal(auth.result?.serverInfo?.name, "lumind-mcp");

  child.kill();
});
