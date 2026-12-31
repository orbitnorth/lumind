import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText, stepCountIs, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createLumind } from "../packages/sdk/src/index.ts";
import { createLumindTools, lumindMiddleware } from "../packages/adapters/src/frameworks/vercel-ai.ts";

function tempDb(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lumind-"));
  return join(dir, name);
}

type AnyTool = { execute?: (input: never, options?: unknown) => Promise<unknown> };
async function execTool(tool: unknown, input: Record<string, unknown>): Promise<any> {
  const execute = (tool as AnyTool).execute;
  assert.equal(typeof execute, "function", "tool must expose execute()");
  return execute!(input as never, {});
}

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

test("vercel-ai: tools remember, recall and forget through the Lumind client", async () => {
  const db = tempDb("vercel-tools.db");
  const lm = createLumind({ dbPath: db, embedding: "hash" });
  try {
    const tools = createLumindTools(lm, { scope: { userId: "u1" }, budgetTokens: 800 });
    const remembered = await execTool(tools.lumind_remember, { content: "User prefers email invoices.", importance: 0.9 });
    assert.equal(remembered.status, "active");
    assert.ok(remembered.id);

    const recalled = await execTool(tools.lumind_recall, { query: "How does the user like invoices?" });
    assert.match(recalled.context, /email invoices/i);
    assert.equal(recalled.requestId.startsWith("req_"), true);
    assert.ok(recalled.items.length >= 1);

    const forgotten = await execTool(tools.lumind_forget, { id: remembered.id, reason: "test cleanup" });
    assert.deepEqual(forgotten, { id: remembered.id, forgotten: true });
    const after = await lm.recall({ query: "email invoices", scope: { userId: "u1" }, k: 5 });
    assert.equal(after.some((h) => h.memory.id === remembered.id), false);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("vercel-ai: middleware packs context before the call and saves the reply after", async () => {
  const db = tempDb("vercel-middleware.db");
  const lm = createLumind({ dbPath: db, embedding: "hash" });
  try {
    await lm.remember({ content: "User's favorite editor is Neovim.", scope: { userId: "u1" } });
    const seenPrompts: string[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        seenPrompts.push(JSON.stringify(options.prompt));
        return {
          content: [{ type: "text", text: "Your favorite editor is Neovim, the unique-zebra choice." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    const wrapped = wrapLanguageModel({
      model,
      middleware: lumindMiddleware(lm, { scope: { userId: "u1" }, budgetTokens: 800, saveAfter: true }),
    });
    const res = await generateText({ model: wrapped, prompt: "What is my favorite editor?" });
    assert.equal(res.text.includes("Neovim"), true);
    assert.ok(seenPrompts[0]?.includes("Neovim"), "packed seed fact must reach the model prompt");
    assert.ok(seenPrompts[0]?.includes("Relevant memory"));

    const saved = await lm.recall({ query: "unique-zebra choice", scope: { userId: "u1" }, k: 5 });
    assert.ok(saved.some((h) => h.memory.content.includes("unique-zebra")), "assistant reply must be saved after generation");
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("vercel-ai: middleware does not save when saveAfter is false", async () => {
  const db = tempDb("vercel-nosave.db");
  const lm = createLumind({ dbPath: db, embedding: "hash" });
  try {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "A reply mentioning quasar-platypus." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    });
    const wrapped = wrapLanguageModel({
      model,
      middleware: lumindMiddleware(lm, { scope: { userId: "u1" }, budgetTokens: 800, saveAfter: false }),
    });
    await generateText({ model: wrapped, prompt: "Say something" });
    const hits = await lm.recall({ query: "quasar-platypus", scope: { userId: "u1" }, k: 5 });
    assert.equal(hits.some((h) => h.memory.content.includes("quasar-platypus")), false);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("vercel-ai: model tool-call loop stores via lumind_remember", async () => {
  const db = tempDb("vercel-toolloop.db");
  const lm = createLumind({ dbPath: db, embedding: "hash" });
  try {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: [{
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "lumind_remember",
              input: JSON.stringify({ content: "User is planning a trip to Lisbon in June." }),
            }],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "I saved your Lisbon trip." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    const res = await generateText({
      model,
      tools: createLumindTools(lm, { scope: { userId: "u1" } }),
      stopWhen: stepCountIs(3),
      prompt: "Remember my Lisbon trip and confirm.",
    });
    assert.equal(res.text.includes("Lisbon"), true);
    assert.equal(res.toolResults.length, 1);
    const hits = await lm.recall({ query: "Lisbon trip June", scope: { userId: "u1" }, k: 5 });
    assert.ok(hits.some((h) => h.memory.content.includes("Lisbon")));
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});
