import { chatJSON } from "../../shared-llm.mjs";
import { openMemory } from "../../shared-memory.mjs";

const FILES = {
  "src/routes/users.ts": "export async function GET(req: Request) {\n  return Response.json({ ok: true, users: [] });\n}\n",
  "README.md": "# Demo API\n- TypeScript strict\n- Validate input\n- Run typecheck before push\n",
};

const TOOLS = {
  read_repo_file: async ({ path }) => ({ path, content: FILES[path] ?? null, error: FILES[path] ? null : "file not found" }),
  get_project_conventions: async () => ({ language: "TypeScript", rules: ["strict types", "validate inputs", "run typecheck before push", "no secrets in git"] }),
  run_checks: async ({ command }) => {
    if (String(command).includes("tsc")) return { command, ok: true, output: "tsc --noEmit: OK" };
    if (String(command).includes("test")) return { command, ok: true, output: "2 tests passed" };
    return { command, ok: false, output: "unknown command" };
  },
};

const TOOL_SPECS = [
  { name: "read_repo_file", args: { path: "string" }, description: "Read a file from the demo repo" },
  { name: "get_project_conventions", args: {}, description: "Get project conventions" },
  { name: "run_checks", args: { command: "string" }, description: "Run a project check command" },
];

export async function runCodingAgent({ memoryMode, dbPath, url, apiKey, projectId = "demo-api" }) {
  const memory = await openMemory({ mode: memoryMode, dbPath, url, apiKey, agentId: "coding-agent" });
  const log = [];
  const messages = [
    "How should I add a new API endpoint in this project?",
    "Run the typecheck and tell me if it's safe to push.",
    "What conventions should I remember for this repo?",
  ];

  for (const userMessage of messages) {
    const packed = await memory.pack(userMessage, { scope: { projectId }, budgetTokens: 400 }).catch(() => null);
    const memContext = packed?.context ? `\nRelevant memory:\n${packed.context}` : "";

    const plan = await chatJSON([
      { role: "user", content:
`You are a coding agent. Decide next action as JSON.
Tools: ${JSON.stringify(TOOL_SPECS)}
User: ${userMessage}
${memContext}
Return JSON: {"tool":nameOrNull,"args":object,"reply":string,"remember":stringOrNull}
"remember" should be a short durable engineering fact/decision worth storing (or null).` }
    ]).catch(() => ({ tool: null, args: {}, reply: "I can help with that.", remember: null }));

    let toolResult = null;
    if (plan.tool && TOOLS[plan.tool]) toolResult = await TOOLS[plan.tool](plan.args || {});

    const final = toolResult ? await chatJSON([
      { role: "user", content:
`You are a coding agent. Return JSON {"reply":string,"remember":stringOrNull}.
User: ${userMessage}
Tool (${plan.tool}) result: ${JSON.stringify(toolResult)}
${memContext}
Be concise and practical.` }
    ]).catch(() => ({ reply: `Tool ${plan.tool} result: ${JSON.stringify(toolResult)}`, remember: plan.remember ?? null })) : plan;

    let rememberText = final.remember ?? plan.remember;
    if (!rememberText) {
      const toolPart = toolResult ? ` Tool ${plan.tool} returned ${JSON.stringify(toolResult).slice(0,120)}.` : "";
      rememberText = `User: ${userMessage.slice(0,120)}. Agent: ${String(final.reply||"").slice(0,120)}.${toolPart}`;
    }
    let rememberResult = null;
    if (rememberText) rememberResult = await memory.remember(rememberText, { scope: { projectId }, kind: "procedural", metadata: { projectId } }).catch(e => ({ error: e.message }));

    log.push({ userMessage, plan, toolResult, reply: final.reply, remembered: rememberText, rememberResult: rememberResult?.memory?.id ?? rememberResult?.id ?? null });
    console.log(`\nUSER: ${userMessage}`);
    if (toolResult) console.log(`TOOL ${plan.tool}:`, JSON.stringify(toolResult));
    console.log(`AGENT: ${final.reply}`);
    if (rememberText) console.log(`MEMORY SAVED: ${rememberText}`);
  }

  const health = await memory.health().catch(() => null);
  const finalRecall = await memory.recall("project conventions and checks", { scope: { projectId }, k: 10 }).catch(() => []);
  await memory.close();
  return { mode: memoryMode, turns: log, health, recalled: finalRecall.map(r => r.memory?.content ?? r.content).filter(Boolean) };
}
