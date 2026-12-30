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
    prompts?: { name: string }[];
    messages?: { role: string; content: { type: string; text: string } }[];
    resources?: { uri: string }[];
    contents?: { uri: string; text: string }[];
    content?: { type: string; text: string }[];
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

test("mcp: stdio JSON-RPC round trip with tools, prompts and resources", { timeout: 30_000 }, async () => {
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
      [
        "memory_audit_bundle",
        "memory_forget",
        "memory_health",
        "memory_inspect",
        "memory_ledger",
        "memory_manifest_diff",
        "memory_manifest_get",
        "memory_manifest_list",
        "memory_pack",
        "memory_projection_reindex",
        "memory_projection_verify",
        "memory_recall",
        "memory_remember",
        "memory_review_list",
        "memory_review_resolve",
        "memory_simulate_retention",
      ],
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
      manifest: { used: number; budget: number; items: unknown[]; requestId: string };
    };
    assert.ok(pack.context.includes("Tuesdays"));
    assert.ok(pack.manifest.used <= pack.manifest.budget);

    const manifestsCall = await request("tools/call", { name: "memory_manifest_list", arguments: { limit: 10 } });
    assert.equal(manifestsCall.result?.isError, undefined);
    const manifests = JSON.parse(manifestsCall.result?.content?.[0]?.text ?? "[]") as { requestId: string }[];
    assert.ok(manifests.some((m) => m.requestId === pack.manifest.requestId));

    const manifestGet = await request("tools/call", { name: "memory_manifest_get", arguments: { requestId: pack.manifest.requestId } });
    assert.equal(manifestGet.result?.isError, undefined);
    const manifestPayload = JSON.parse(manifestGet.result?.content?.[0]?.text ?? "{}") as { manifest: { requestId: string }; explanation: string[] };
    assert.equal(manifestPayload.manifest.requestId, pack.manifest.requestId);
    assert.ok(Array.isArray(manifestPayload.explanation));

    const auditCall = await request("tools/call", { name: "memory_audit_bundle", arguments: { scope: { agentId: "ops" }, limitManifests: 10, limitLedger: 20 } });
    assert.equal(auditCall.result?.isError, undefined);
    const audit = JSON.parse(auditCall.result?.content?.[0]?.text ?? "{}") as { manifests: unknown[]; ledger: unknown[]; health: { total: number } };
    assert.ok(audit.manifests.length >= 1);
    assert.ok(audit.ledger.length > 0);

    // Review queue over MCP: create a contradiction, list + resolve it, and
    // read health/ledger without leaving the protocol.
    await request("tools/call", {
      name: "memory_remember",
      arguments: { content: "Service timeout is 30 seconds.", scope: { agentId: "ops" } },
    });
    await request("tools/call", {
      name: "memory_remember",
      arguments: { content: "Service timeout is 5 seconds.", scope: { agentId: "ops" } },
    });
    const reviewsCall = await request("tools/call", {
      name: "memory_review_list",
      arguments: { status: "open" },
    });
    const reviews = JSON.parse(reviewsCall.result?.content?.[0]?.text ?? "[]") as { id: string; kind: string }[];
    const contradictionReview = reviews.find((r) => r.kind === "contradiction");
    assert.ok(contradictionReview, "expected an open contradiction review over MCP");

    const resolved = await request("tools/call", {
      name: "memory_review_resolve",
      arguments: { reviewId: contradictionReview.id, action: "supersede", reason: "mcp test: newer timeout wins" },
    });
    assert.equal(resolved.result?.isError, undefined);
    const resolvedMemory = JSON.parse(resolved.result?.content?.[0]?.text ?? "{}") as { status: string };
    assert.equal(resolvedMemory.status, "superseded");

    const resolveNoReason = await request("tools/call", {
      name: "memory_review_resolve",
      arguments: { reviewId: contradictionReview.id, action: "keep" },
    });
    assert.equal(resolveNoReason.result?.isError, true);
    assert.match(resolveNoReason.result?.content?.[0]?.text ?? "", /reason/);

    const healthCall = await request("tools/call", { name: "memory_health", arguments: { scope: { agentId: "ops" } } });
    const health = JSON.parse(healthCall.result?.content?.[0]?.text ?? "{}") as { total: number };
    // ops scope: the deploy memory from earlier in this test plus both timeouts.
    assert.equal(health.total, 3);

    const ledgerCall = await request("tools/call", { name: "memory_ledger", arguments: { limit: 20 } });
    const ledgerEvents = JSON.parse(ledgerCall.result?.content?.[0]?.text ?? "[]") as { event: string }[];
    assert.ok(ledgerEvents.length > 0 && ledgerEvents.some((e) => e.event === "memory.remembered"));

    const retentionCall = await request("tools/call", {
      name: "memory_simulate_retention",
      arguments: { capacity: 1, policy: "utility" },
    });
    assert.equal(retentionCall.result?.isError, undefined);

    const promptsList = await request("prompts/list");
    assert.deepEqual(
      promptsList.result?.prompts?.map((p) => p.name).sort(),
      ["memory_pack", "memory_review"],
    );
    const promptGet = await request("prompts/get", {
      name: "memory_pack",
      arguments: { query: "deploy schedule", budgetTokens: "200" },
    });
    assert.match(promptGet.result?.messages?.[0]?.content?.text ?? "", /deploy schedule/);

    const resourcesList = await request("resources/list");
    assert.deepEqual(
      resourcesList.result?.resources?.map((r) => r.uri).sort(),
      ["lumind://health", "lumind://ledger"],
    );
    const ledgerResource = await request("resources/read", { uri: "lumind://ledger" });
    const ledgerText = ledgerResource.result?.contents?.[0]?.text ?? "";
    assert.ok(ledgerText.includes("memory.remembered"));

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
    // The forgotten deploy memory is gone; other ops memories may still rank.
    const afterHits = JSON.parse(after.result?.content?.[0]?.text ?? "[]") as { memory: { content: string } }[];
    assert.ok(!afterHits.some((h) => h.memory.content.includes("Tuesdays")));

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
