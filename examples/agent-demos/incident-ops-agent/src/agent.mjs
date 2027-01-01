import { chatJSON } from "../../shared-llm.mjs";
import { executeTool, renderToolsForPrompt } from "./tools.mjs";
import { openMemory, summarizeMemories } from "./memory.mjs";
import { buildMemoryExtractionPrompt, buildSystemPrompt } from "./prompt.mjs";

function extractJson(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch {}
  }
  const aStart = raw.indexOf("[");
  const aEnd = raw.lastIndexOf("]");
  if (aStart >= 0 && aEnd > aStart) {
    try { return JSON.parse(raw.slice(aStart, aEnd + 1)); } catch {}
  }
  return null;
}

function fallbackMemories({ service, question, toolResults, answer }) {
  const items = [];
  for (const r of toolResults) {
    if (r.name === "get_service_status" && r.result?.service) {
      items.push({ content: `${r.result.service} status observed: ${r.result.state} (${r.result.errorRate} errors, p95 ${r.result.p95LatencyMs}ms). Symptom: ${r.result.symptom ?? "none"}.`, kind: "episodic", confidence: 0.8 });
    }
    if (r.name === "lookup_runbook" && r.result?.knownCause) {
      items.push({ content: `Runbook for ${r.result.service} ${r.result.symptom}: ${r.result.knownCause}`, kind: "procedural", confidence: 0.9 });
    }
    if (r.name === "open_incident" && r.result?.id) {
      items.push({ content: `Incident ${r.result.id} opened for ${r.result.service} (${r.result.severity}, owner ${r.result.owner}, ${r.result.channel}). Summary: ${r.result.summary}`, kind: "episodic", confidence: 0.95 });
    }
    if (r.name === "post_update" && r.result?.update) {
      items.push({ content: `Update posted to ${r.result.update.incidentId}: ${r.result.update.message}`, kind: "episodic", confidence: 0.9 });
    }
    if (r.name === "get_customer_impact" && r.result?.impactedCustomers?.length) {
      items.push({ content: `${r.result.service} customer impact: ${r.result.impactedCustomers.join(", ")}. ${r.result.note}`, kind: "semantic", confidence: 0.85 });
    }
  }
  if (items.length === 0 && answer) {
    items.push({ content: `Ops note (${service}): ${question} -> ${String(answer).slice(0, 180)}`, kind: "episodic", confidence: 0.6 });
  }
  return items.slice(0, 4);
}

async function maybeExtractMemories({ question, toolResults, answer }) {
  const prompt = buildMemoryExtractionPrompt({ question, toolResults, answer });
  const raw = await chatJSON([{ role: "user", content: prompt }]).catch(() => "");
  const parsed = extractJson(raw);
  if (Array.isArray(parsed) && parsed.length) {
    return parsed
      .filter((x) => x && typeof x.content === "string" && x.content.trim())
      .slice(0, 4)
      .map((x) => ({ content: x.content.trim(), kind: x.kind || "semantic", confidence: typeof x.confidence === "number" ? x.confidence : 0.8 }));
  }
  return fallbackMemories({ service: question.service, question: question.text ?? question, toolResults, answer });
}

async function answerWithTools({ question, memoryText, recalledMemories }) {
  const messages = [
    { role: "system", content: buildSystemPrompt({ tools: renderToolsForPrompt(), memoryText }) },
    { role: "user", content: question },
  ];
  const toolResults = [];
  for (let i = 0; i < 4; i++) {
    const raw = await chatJSON(messages).catch(() => "");
    const parsed = extractJson(raw);
    if (parsed && typeof parsed.final === "string" && parsed.final.trim()) return { answer: parsed.final.trim(), toolResults };
    if (parsed && typeof parsed.tool === "string") {
      const result = await executeTool(parsed.tool, parsed.args || {});
      toolResults.push({ name: parsed.tool, args: parsed.args || {}, result });
      messages.push({ role: "assistant", content: JSON.stringify(parsed) });
      messages.push({ role: "user", content: `Tool result: ${JSON.stringify(result)}` });
      continue;
    }
    // fallback: if model is messy, run minimal useful tools directly
    if (toolResults.length === 0) {
      const service = guessService(question);
      const status = await executeTool("get_service_status", { service });
      toolResults.push({ name: "get_service_status", args: { service }, result: status });
      const runbook = await executeTool("lookup_runbook", { service, symptom: String(question) });
      toolResults.push({ name: "lookup_runbook", args: { service, symptom: String(question) }, result: runbook });
      const impact = await executeTool("get_customer_impact", { service });
      toolResults.push({ name: "get_customer_impact", args: { service }, result: impact });
      if (/open an incident|open incident|incident if needed/i.test(String(question))) {
        const opened = await executeTool("open_incident", { service, severity: "sev2", summary: status?.symptom || `Issue detected on ${service}` });
        toolResults.push({ name: "open_incident", args: { service, severity: "sev2", summary: status?.symptom || `Issue detected on ${service}` }, result: opened });
      }
      messages.push({ role: "user", content: `Tool results: ${JSON.stringify(toolResults)}. Return final JSON now.` });
      continue;
    }
    return { answer: fallbackAnswer({ question, toolResults, recalledMemories }), toolResults };
  }
  return { answer: fallbackAnswer({ question, toolResults, recalledMemories }), toolResults };
}

function guessService(text) {
  const q = String(text).toLowerCase();
  if (q.includes("billing")) return "billing";
  if (q.includes("dashboard")) return "dashboard";
  return "api";
}

function fallbackAnswer({ question, toolResults, recalledMemories }) {
  const status = toolResults.find((t) => t.name === "get_service_status")?.result;
  const impact = toolResults.find((t) => t.name === "get_customer_impact")?.result;
  const runbook = toolResults.find((t) => t.name === "lookup_runbook")?.result;
  const incident = toolResults.find((t) => t.name === "open_incident")?.result;
  const prior = (recalledMemories || []).map((m) => m.content).filter(Boolean);
  const parts = [];
  if (status?.service) parts.push(`${status.service} is ${status.state} (${status.errorRate} errors, p95 ${status.p95LatencyMs}ms)${status.symptom ? `; symptom: ${status.symptom}` : ""}.`);
  if (impact?.impactedCustomers?.length) parts.push(`Impacted customers: ${impact.impactedCustomers.join(", ")}.`);
  const cause = runbook?.knownCause || prior.find((p) => /cause|runbook|middleware/i.test(p));
  if (cause) parts.push(`Likely cause/runbook: ${cause}`);
  if (incident?.id) parts.push(`Incident ${incident.id} opened (${incident.severity}, owner ${incident.owner}, ${incident.channel}).`);
  if (prior.length && !incident) parts.push(`Known from memory: ${prior.slice(0, 2).join(" | ")}`);
  if (parts.length === 0 && prior.length) return `From Lumind memory: ${prior.slice(0, 3).join(" | ")}`;
  if (parts.length === 0) return `Investigated ${guessService(question)}. No structured tool result available.`;
  return parts.join(" ");
}

export async function runIncidentOpsDemo(config) {
  const memory = await openMemory(config);
  const sessions = [
    {
      name: "Session 1: investigate and open incident",
      service: "api",
      question: "API is returning 500 errors on POST /v1/events. What is happening, who owns it, and what should we do now? Open an incident if needed.",
    },
    {
      name: "Session 2: follow-up using memory",
      service: "api",
      question: "Give me a quick update for the API incident. What was the likely cause and what should we tell impacted customers? Use what we already know.",
    },
  ];

  console.log(`\n=== Incident Ops Agent (${memory.mode}) ===`);
  if (memory.health) {
    const h = await memory.health().catch(() => null);
    if (h) console.log(`health: ${JSON.stringify(h)}`);
  }

  for (const session of sessions) {
    console.log(`\n--- ${session.name} ---`);
    const packed = await memory.packContext({ service: session.service, question: session.question, budgetTokens: 700 });
    console.log("recalled memories:");
    for (const line of summarizeMemories(packed.memories)) console.log(`  ${line}`);

    const { answer, toolResults } = await answerWithTools({ question: session.question, memoryText: packed.text, recalledMemories: packed.memories });
    console.log("tools:");
    for (const t of toolResults) console.log(`  - ${t.name}(${JSON.stringify(t.args)})`);
    console.log(`answer: ${answer}`);

    const extracted = await maybeExtractMemories({ question: { text: session.question, service: session.service }, toolResults, answer });
    for (const item of extracted) {
      await memory.rememberFact({ content: item.content, service: session.service, kind: item.kind, confidence: item.confidence, metadata: { source: "incident-ops-demo" } });
    }
    console.log("saved memories:");
    for (const item of extracted) console.log(`  - [${item.kind}] ${item.content}`);
  }

  const finalRecall = await memory.recallFacts({ service: "api", query: "api incident cause owner customer update runbook", k: 10 });
  console.log("\nfinal recall (api scope):");
  for (const line of summarizeMemories(finalRecall)) console.log(`  ${line}`);
  const stats = await memory.stats?.().catch(() => null);
  if (stats) console.log(`stats: ${JSON.stringify(stats)}`);

  await memory.close?.();
}
