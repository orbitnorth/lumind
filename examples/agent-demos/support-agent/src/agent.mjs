import { chatJSON } from "../../shared-llm.mjs";
import { openMemory } from "../../shared-memory.mjs";

const ORDERS = {
  "ORD-1001": { id: "ORD-1001", customer: "Acme Co", item: "Pro plan", amount: 49, status: "paid", date: "2027-01-10" },
  "ORD-1002": { id: "ORD-1002", customer: "Acme Co", item: "Addon seats", amount: 30, status: "refunded", date: "2027-01-12" },
};

const TOOLS = {
  lookup_order: async ({ orderId }) => ORDERS[orderId] ?? { error: "order not found", orderId },
  get_refund_policy: async () => ({ windowDays: 14, conditions: ["unused seats only", "no chargeback"], refundMethod: "original payment method" }),
  create_ticket: async ({ orderId, reason, priority = "normal" }) => ({ ticketId: "TCK-" + Math.floor(Math.random()*9000+1000), orderId, reason, priority, status: "open" }),
};

const TOOL_SPECS = [
  { name: "lookup_order", args: { orderId: "string" }, description: "Look up an order by id" },
  { name: "get_refund_policy", args: {}, description: "Get refund policy" },
  { name: "create_ticket", args: { orderId: "string", reason: "string", priority: "normal|high" }, description: "Create a support ticket" },
];

export async function runSupportAgent({ memoryMode, dbPath, url, apiKey, customerId = "cust_acme" }) {
  const memory = await openMemory({ mode: memoryMode, dbPath, url, apiKey, agentId: "support-agent" });
  const log = [];
  const messages = [
    "Hi, I need help with order ORD-1001. Can I get a refund?",
    "Also remember that I prefer email updates.",
    "Thanks. What do you remember about my preferences and this order?",
  ];

  for (const userMessage of messages) {
    // recall/pack memory before answering
    const packed = await memory.pack(userMessage, { scope: { userId: customerId }, budgetTokens: 400 }).catch(() => null);
    const memContext = packed?.context ? `\nRelevant memory:\n${packed.context}` : "";

    const plan = await chatJSON([
      { role: "user", content:
`You are a support agent. Decide next action as JSON.
Tools: ${JSON.stringify(TOOL_SPECS)}
User: ${userMessage}
${memContext}
Return JSON: {"tool":nameOrNull,"args":object,"reply":string,"remember":stringOrNull}
"remember" should be a short durable fact worth storing (or null). Use tool null when no tool needed.` }
    ]).catch(() => ({ tool: null, args: {}, reply: "I'll help with that.", remember: null }));

    let toolResult = null;
    if (plan.tool && TOOLS[plan.tool]) {
      toolResult = await TOOLS[plan.tool](plan.args || {});
    }

    const final = toolResult ? await chatJSON([
      { role: "user", content:
`You are a support agent. Write final reply as JSON {"reply":string,"remember":stringOrNull}.
User: ${userMessage}
Tool (${plan.tool}) result: ${JSON.stringify(toolResult)}
${memContext}
Keep reply concise and factual.` }
    ]).catch(() => ({ reply: `I checked ${plan.tool}: ${JSON.stringify(toolResult)}`, remember: plan.remember ?? null })) : plan;

    let rememberText = final.remember ?? plan.remember;
    if (!rememberText) {
      const toolPart = toolResult ? ` Tool ${plan.tool} returned ${JSON.stringify(toolResult).slice(0,120)}.` : "";
      rememberText = `User: ${userMessage.slice(0,120)}. Agent: ${String(final.reply||"").slice(0,120)}.${toolPart}`;
    }
    let rememberResult = null;
    if (rememberText) {
      rememberResult = await memory.remember(rememberText, { scope: { userId: customerId }, metadata: { customerId } }).catch(e => ({ error: e.message }));
    }

    const row = { userMessage, plan, toolResult, reply: final.reply, remembered: rememberText, rememberResult: rememberResult?.memory?.id ?? rememberResult?.id ?? null };
    log.push(row);
    console.log(`\nUSER: ${userMessage}`);
    if (toolResult) console.log(`TOOL ${plan.tool}:`, JSON.stringify(toolResult));
    console.log(`AGENT: ${final.reply}`);
    if (rememberText) console.log(`MEMORY SAVED: ${rememberText}`);
  }

  const health = await memory.health().catch(() => null);
  const finalRecall = await memory.recall("customer preferences and order", { scope: { userId: customerId }, k: 10 }).catch(() => []);
  await memory.close();
  return { mode: memoryMode, turns: log, health, recalled: finalRecall.map(r => r.memory?.content ?? r.content).filter(Boolean) };
}

