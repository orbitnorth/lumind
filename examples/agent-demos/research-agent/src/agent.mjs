import { chatJSON } from "../../shared-llm.mjs";
import { openMemory } from "../../shared-memory.mjs";

const NOTES = [
  { id: "n1", title: "Lumind positioning", text: "Lumind is hosted memory for AI agents with inspectable manifests, budgeted context packing, and explicit memory controls." },
  { id: "n2", title: "MCP", text: "Hosted Lumind exposes MCP at /api/mcp with project API key auth. Local MCP is also available as stdio server." },
  { id: "n3", title: "Pricing", text: "Hosted Lumind is currently Free early access with generous limits. No paid tiers yet." },
];

const TOOLS = {
  search_notes: async ({ query }) => {
    const q = String(query).toLowerCase();
    return NOTES.filter(n => (n.title+n.text).toLowerCase().includes(q.split(/\s+/)[0] || "")).slice(0,3);
  },
  get_source: async ({ id }) => NOTES.find(n => n.id === id) ?? { error: "not found" },
  save_finding: async ({ finding }) => ({ saved: true, finding }),
};

const TOOL_SPECS = [
  { name: "search_notes", args: { query: "string" }, description: "Search local research notes" },
  { name: "get_source", args: { id: "string" }, description: "Get a note by id" },
  { name: "save_finding", args: { finding: "string" }, description: "Save a research finding" },
];

export async function runResearchAgent({ memoryMode, dbPath, url, apiKey, workspace = "lumind-research" }) {
  const memory = await openMemory({ mode: memoryMode, dbPath, url, apiKey, agentId: "research-agent" });
  const log = [];
  const messages = [
    "Research what Lumind hosted offers (MCP and pricing).",
    "Give me a short recommendation for a developer evaluating Lumind.",
    "What did we learn so far?",
  ];

  for (const userMessage of messages) {
    const packed = await memory.pack(userMessage, { scope: { workspace }, budgetTokens: 500 }).catch(() => null);
    const memContext = packed?.context ? `\nRelevant memory:\n${packed.context}` : "";

    const plan = await chatJSON([
      { role: "user", content:
`You are a research agent. Decide next action as JSON.
Tools: ${JSON.stringify(TOOL_SPECS)}
User: ${userMessage}
${memContext}
Return JSON: {"tool":nameOrNull,"args":object,"reply":string,"remember":stringOrNull}
"remember" should be a short factual finding worth storing (or null).` }
    ]).catch(() => ({ tool: null, args: {}, reply: "I can research that.", remember: null }));

    let toolResult = null;
    if (plan.tool && TOOLS[plan.tool]) toolResult = await TOOLS[plan.tool](plan.args || {});

    const final = toolResult ? await chatJSON([
      { role: "user", content:
`You are a research agent. Return JSON {"reply":string,"remember":stringOrNull}.
User: ${userMessage}
Tool (${plan.tool}) result: ${JSON.stringify(toolResult)}
${memContext}
Be concise. Cite note ids when used.` }
    ]).catch(() => ({ reply: `Found: ${JSON.stringify(toolResult)}`, remember: plan.remember ?? null })) : plan;

    let rememberText = final.remember ?? plan.remember;
    if (!rememberText) {
      const toolPart = toolResult ? ` Tool ${plan.tool} returned ${JSON.stringify(toolResult).slice(0,120)}.` : "";
      rememberText = `User: ${userMessage.slice(0,120)}. Agent: ${String(final.reply||"").slice(0,120)}.${toolPart}`;
    }
    let rememberResult = null;
    if (rememberText) rememberResult = await memory.remember(rememberText, { scope: { workspace }, kind: "semantic", metadata: { workspace } }).catch(e => ({ error: e.message }));

    log.push({ userMessage, plan, toolResult, reply: final.reply, remembered: rememberText, rememberResult: rememberResult?.memory?.id ?? rememberResult?.id ?? null });
    console.log(`\nUSER: ${userMessage}`);
    if (toolResult) console.log(`TOOL ${plan.tool}:`, JSON.stringify(toolResult));
    console.log(`AGENT: ${final.reply}`);
    if (rememberText) console.log(`MEMORY SAVED: ${rememberText}`);
  }

  const health = await memory.health().catch(() => null);
  const finalRecall = await memory.recall("Lumind hosted MCP pricing recommendation", { scope: { workspace }, k: 10 }).catch(() => []);
  await memory.close();
  return { mode: memoryMode, turns: log, health, recalled: finalRecall.map(r => r.memory?.content ?? r.content).filter(Boolean) };
}
