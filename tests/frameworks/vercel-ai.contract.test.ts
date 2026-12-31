// Contract suite for the Vercel AI SDK adapter.
//
// Purpose: a bump of the `ai`/`zod` peer dependencies must break THIS suite
// before it breaks users. It exercises the adapter through the real AI SDK
// runtime (generateText + mock model), asserts the runtime shapes the
// adapter depends on, checks the installed framework major lies inside the
// declared peer range, and smoke-runs the runnable example offline.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateText, stepCountIs, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createLumind } from "../../packages/sdk/src/index.ts";
import { createLumindTools, lumindMiddleware } from "../../packages/adapters/src/frameworks/vercel-ai.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function majorOf(version: string): number {
  return Number(version.split(".")[0]);
}

function peerRangeMajors(range: string): number[] {
  return range.split("||").map((part) => {
    const m = part.trim().match(/\^?(\d+)/);
    assert.ok(m, `cannot parse peer range part: ${part}`);
    return Number(m[1]);
  });
}

test("contract(vercel-ai): installed framework majors satisfy declared peer ranges", () => {
  const sdkPkg = JSON.parse(readFileSync(join(repoRoot, "packages/sdk/package.json"), "utf8")) as {
    peerDependencies: Record<string, string>;
  };
  for (const pkg of ["ai", "zod"] as const) {
    const installed = JSON.parse(readFileSync(join(repoRoot, "node_modules", pkg, "package.json"), "utf8")) as { version: string };
    const range = sdkPkg.peerDependencies[pkg];
    assert.ok(range, `sdk package.json must declare a peer range for ${pkg}`);
    assert.ok(
      peerRangeMajors(range).includes(majorOf(installed.version)),
      `${pkg} ${installed.version} is outside declared peer range ${range}; update the adapter or the range`,
    );
  }
});

test("contract(vercel-ai): tool and middleware shapes the adapter depends on", () => {
  const lm = createLumind({ dbPath: ":memory:", embedding: "hash" });
  try {
    const tools = createLumindTools(lm, { scope: { userId: "u1" } });
    assert.deepEqual(Object.keys(tools).sort(), ["lumind_forget", "lumind_recall", "lumind_remember"]);
    for (const tool of Object.values(tools)) {
      assert.equal(typeof (tool as { execute?: unknown }).execute, "function");
      assert.equal(typeof (tool as { description?: unknown }).description, "string");
      assert.ok((tool as { inputSchema?: unknown }).inputSchema, "tool must carry an inputSchema");
    }
    const middleware = lumindMiddleware(lm, {});
    assert.equal(middleware.specificationVersion, "v4");
    assert.equal(typeof middleware.transformParams, "function");
    assert.equal(typeof middleware.wrapGenerate, "function");
  } finally {
    lm.close();
  }
});

test("contract(vercel-ai): real generateText round-trip (pack injection + tool loop + save-after)", async () => {
  const lm = createLumind({ dbPath: ":memory:", embedding: "hash" });
  try {
    const scope = { userId: "contract-user" };
    await lm.remember({ content: "Contract seed: the launch code is amber badger.", scope });
    await lm.remember({ content: "Other tenant secret: crimson otter phrase.", scope: { userId: "someone-else" } });

    const seenPrompts: string[] = [];
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        calls++;
        seenPrompts.push(JSON.stringify(options.prompt));
        if (calls === 1) {
          return {
            content: [{
              type: "tool-call",
              toolCallId: "contract-1",
              toolName: "lumind_remember",
              input: JSON.stringify({ content: "Contract saved: ship checklist item nine is done." }),
            }],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "Amber badger noted; checklist saved." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    const wrapped = wrapLanguageModel({
      model,
      middleware: lumindMiddleware(lm, { scope, budgetTokens: 800, saveAfter: true }),
    });
    const res = await generateText({
      model: wrapped,
      system: "You are a contract test assistant.",
      tools: createLumindTools(lm, { scope, budgetTokens: 800 }),
      stopWhen: stepCountIs(3),
      prompt: "What is the launch code? Also save that checklist item nine is done.",
    });
    assert.equal(res.text.includes("Amber badger"), true);
    assert.equal(res.toolResults.length, 1);
    // Pack injected into the existing system prompt; other tenant's fact absent.
    assert.ok(seenPrompts[0]?.includes("amber badger"), "seed fact must be packed into the prompt");
    assert.ok(seenPrompts[0]?.includes("You are a contract test assistant."), "existing system prompt preserved");
    assert.equal(seenPrompts[0]?.includes("crimson otter"), false, "other tenant fact must never be packed");

    const savedByTool = await lm.recall({ query: "checklist item nine", scope, k: 5 });
    assert.ok(savedByTool.some((h) => h.memory.content.includes("checklist item nine")));
    const savedReply = await lm.recall({ query: "Amber badger noted checklist saved", scope, k: 5 });
    assert.ok(savedReply.some((h) => h.memory.content.includes("Amber badger noted")));
  } finally {
    lm.close();
  }
});

test("contract(vercel-ai): invalid tool input is rejected by the framework, nothing stored", async () => {
  const lm = createLumind({ dbPath: ":memory:", embedding: "hash" });
  try {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{
          type: "tool-call",
          toolCallId: "bad-1",
          toolName: "lumind_remember",
          input: JSON.stringify({}), // missing required content
        }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage,
        warnings: [],
      }),
    });
    const res = await generateText({
      model,
      tools: createLumindTools(lm, { scope: { userId: "u1" } }),
      stopWhen: stepCountIs(2),
      prompt: "Try to remember an empty thing.",
    });
    assert.equal(res.toolResults.length, 0);
    const stepContent = JSON.stringify(res.steps[0]?.content ?? []);
    assert.match(stepContent, /tool-error|error/);
    const hits = await lm.recall({ query: "anything at all", scope: { userId: "u1" }, k: 5 });
    assert.equal(hits.length, 0);
  } finally {
    lm.close();
  }
});

test("contract(vercel-ai): runnable example exits 0 offline and prints a manifest", () => {
  const run = spawnSync(process.execPath, ["examples/vercel-ai-agent/index.ts"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env },
  });
  assert.equal(run.status, 0, `example failed:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /final pack manifest/);
  assert.match(run.stdout, /manifest req_/);
});
