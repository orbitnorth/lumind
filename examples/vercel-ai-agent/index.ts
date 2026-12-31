// Vercel AI SDK agent with Lumind memory tools + middleware.
//
// Demonstrates:
// 1. Lumind memory tools (lumind_remember / lumind_recall / lumind_forget)
//    the model can call through the AI SDK's tool loop,
// 2. middleware that packs budgeted context before each model call and
//    saves the assistant reply afterwards,
// 3. the pack manifest printed at the end, so what entered context (and
//    what it cost in tokens) is inspectable.
//
// Runs fully offline with a mock language model — no API key needed.
// For a live model, swap MockLanguageModelV4 for a real provider model.
//
// Run: pnpm example:vercel-ai

import { generateText, stepCountIs, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createLumind, formatManifest } from "../../packages/sdk/src/index.ts";
import { createLumindTools, lumindMiddleware } from "../../packages/adapters/src/frameworks/vercel-ai.ts";
import { bullets, demoDatabase, describeRuntime, section } from "../lib/demo.ts";

const demo = demoDatabase("vercel-ai");
const scope = { userId: "usr_42" };
const lm = createLumind({ dbPath: demo.dbPath, embedding: "hash" });
console.log(`vercel-ai-agent db: ${demo.dbPath}`);
describeRuntime(lm);

try {
  section("seed customer memory");
  await lm.remember({ content: "Customer prefers invoices by email.", scope, importance: 0.9, metadata: { pin: true } });
  await lm.remember({ content: "Acme Corp: Enterprise plan.", scope, importance: 0.9 });
  bullets(["seeded 2 memories for usr_42"]);

  section("generateText with Lumind tools + middleware (mock model)");
  let calls = 0;
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
  const mock = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      if (calls === 1) {
        return {
          content: [{
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "lumind_remember",
            input: JSON.stringify({ content: "Send Acme invoices to billing@acme.example on the 1st of the month.", importance: 0.8 }),
          }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: "Done. You like invoices by email, you are on the Enterprise plan, and I remembered the billing address billing@acme.example." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      };
    },
  });
  const model = wrapLanguageModel({
    model: mock,
    middleware: lumindMiddleware(lm, { scope, budgetTokens: 800, saveAfter: true }),
  });
  const res = await generateText({
    model,
    tools: createLumindTools(lm, { scope, budgetTokens: 800 }),
    stopWhen: stepCountIs(3),
    prompt: "Please remember to send invoices to billing@acme.example on the 1st. Then tell me how I like invoices and which plan I am on.",
  });
  console.log(`model: ${res.text}`);
  bullets([`tool executions: ${res.toolResults.length}`, `model calls: ${calls}`]);

  section("what recall finds afterwards");
  const hits = await lm.recall({ query: "billing address invoices", scope, k: 5 });
  bullets(hits.map((h) => `${h.memory.content} (score ${h.score.toFixed(3)})`));

  section("final pack manifest");
  const packed = await lm.pack({ query: "How are invoices handled for this customer?", scope, budgetTokens: 800 });
  bullets(formatManifest(packed.manifest));
} finally {
  lm.close();
  demo.cleanup();
}
