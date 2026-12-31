// EVAL-1: one-command eval harness.
//
//   node evals/run.ts --suite fixture --systems lumind,full-context,bm25 --out evals/reports/fixture
//   node evals/run.ts --suite longmemeval-s --data ./longmemeval.jsonl --out evals/reports/longmemeval-s
//
// Suites:
// - fixture: built-in synthetic smoke cases (8 questions). Verifies the
//   harness plumbing only; it is NOT a quality claim and must not be quoted
//   as one.
// - longmemeval-s / longmemeval-mini / file: reads a JSONL (or JSON array)
//   file you supply via --data. Nothing is downloaded: check the dataset
//   license yourself and convert it to the shape below first. Required per
//   line: question, answer (the gold), and contexts (the passages to ingest).
//   Aliases accepted: question_id/id, gold/expected, haystack/haystack_sessions/
//   documents/context.
//
// Systems always include the full-context baseline unless you say otherwise:
// - lumind: ingest contexts, answer from the pack() context (budget 800).
// - full-context: answer from every context passage joined together.
// - bm25: answer from the top-5 recall() hits joined together.
//
// The "answerer" is an offline extractive stand-in (the sentence with the
// largest content-word overlap with the question), not an LLM. Correctness is
// normalized containment of the gold answer in the extracted sentence. Cost
// is therefore not measured (null), and embedder/tokenizer versions are
// recorded in every report. Swap the answerer for a real model only behind
// explicit keys; the harness itself never calls a network.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  answerStyleSystemPrompt,
  contentWords,
  createLumind,
  createOpenAiDistiller,
  createOpenAiSessionObserver,
  parseReferenceDate,
  resolveAnswerStyle,
  tokenEstimate,
  type AnswerStyle,
} from "../packages/sdk/src/index.ts";

type EvalTurn = { role?: string; content: string; date?: string };
type EvalCase = {
  id: string;
  question: string;
  answer: string;
  questionType?: string;
  questionDate?: string;
  contexts: string[];
  /** Structured sessions preserved from datasets like LongMemEval (dates + speaker roles). */
  sessions?: { date?: string; turns: EvalTurn[] }[];
};
type SystemName = "lumind" | "full-context" | "bm25";
type EvalMode = "structured" | "legacy";

const ALL_SYSTEMS: SystemName[] = ["lumind", "full-context", "bm25"];
const PACK_BUDGET = (() => { const n = Number(process.env.LUMIND_EVAL_PACK_BUDGET ?? "800"); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 800; })();

const FIXTURE_CASES: EvalCase[] = [
  {
    id: "q01-invoice-channel",
    question: "How does the customer prefer to receive invoices?",
    answer: "Customer prefers invoices by email.",
    contexts: ["Customer prefers invoices by email.", "Customer is on the Pro plan.", "Support hours are Monday to Friday."],
  },
  {
    id: "q02-timeout",
    question: "What is the service timeout?",
    answer: "Service timeout is 30 seconds.",
    contexts: ["Service timeout is 30 seconds.", "The API is stable.", "Deploy freeze starts Monday."],
  },
  {
    id: "q03-deploy-day",
    question: "When do deploys happen?",
    answer: "Deploys happen on Tuesdays.",
    contexts: ["Deploys happen on Tuesdays.", "The office opens at 9am.", "Project X uses Postgres."],
  },
  {
    id: "q04-timezone",
    question: "What is the user's timezone?",
    answer: "User timezone is CET.",
    contexts: ["User timezone is CET.", "User speaks French.", "User lives in Paris."],
  },
  {
    id: "q05-rate-limit",
    question: "What is Acme's API rate limit?",
    answer: "Acme API rate limit is 100 rpm.",
    contexts: ["Acme API rate limit is 100 rpm.", "Acme timeout is 30 seconds.", "The API is stable."],
  },
  {
    id: "q06-repo-owner",
    question: "Who is the owner of repo A?",
    answer: "Alice is the owner of repo A.",
    contexts: ["Alice is the owner of repo A.", "Bob reviewed repo B yesterday.", "Repo A CI is green."],
  },
  {
    id: "q07-dog",
    question: "Does the user have a dog?",
    answer: "User has a dog.",
    contexts: ["User has a dog.", "User has two cats.", "User lives in Berlin."],
  },
  {
    id: "q08-plan",
    question: "What plan is the user on?",
    answer: "User plan is Pro.",
    contexts: ["User plan is Pro.", "User invoice address is in Lyon.", "Support is closed on Sundays."],
  },
];

function parseArgs(argv: string[]): { suite: string; systems: SystemName[]; out: string; data?: string; limit?: number; mode: EvalMode; stratified: boolean; answerStyle?: AnswerStyle; decompose?: "auto" | "off"; rerank?: "off" | "auto" | "local"; embeddingModel?: string; distill?: boolean; observe?: boolean } {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const suite = flag("--suite") ?? "fixture";
  const systemsRaw = flag("--systems") ?? "lumind,full-context,bm25";
  const systems = systemsRaw.split(",").map((s) => s.trim()).filter((s) => s.length > 0) as SystemName[];
  for (const s of systems) {
    if (!ALL_SYSTEMS.includes(s)) throw new Error(`unknown system "${s}" (expected one of ${ALL_SYSTEMS.join(", ")})`);
  }
  if (systems.length === 0) throw new Error("--systems must name at least one system");
  const out = flag("--out") ?? join("evals", "reports", suite);
  const limitRaw = flag("--limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const modeRaw = (flag("--mode") ?? process.env.LUMIND_EVAL_MODE ?? "structured").toLowerCase();
  const mode: EvalMode = modeRaw === "legacy" ? "legacy" : "structured";
  const stratified = argv.includes("--stratified") || process.env.LUMIND_EVAL_STRATIFIED === "1";
  const styleRaw = (flag("--answer-style") ?? process.env.LUMIND_EVAL_ANSWER_STYLE ?? "").toLowerCase();
  const validStyles = new Set(["auto", "strict", "preference", "compose", "inference", "factual", "counting", "temporal"]);
  const answerStyle = validStyles.has(styleRaw) ? (styleRaw as AnswerStyle) : undefined;
  const decomposeRaw = (flag("--decompose") ?? "").toLowerCase();
  const decompose = decomposeRaw === "off" ? "off" : decomposeRaw === "auto" ? "auto" : undefined;
  const rerankRaw = (flag("--rerank") ?? "").toLowerCase();
  const rerank = (rerankRaw === "off" || rerankRaw === "auto" || rerankRaw === "local") ? (rerankRaw as "off"|"auto"|"local") : undefined;
  const embeddingModel = flag("--embedding-model") ?? undefined;
  const distill = argv.includes("--distill");
  const observe = argv.includes("--observe");
  return { suite, systems, out, data: flag("--data"), limit: limit && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined, mode, stratified, answerStyle, decompose, rerank, embeddingModel, distill, observe };
}

function flattenContext(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(flattenContext).join("\n");
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["content", "text", "session", "turns", "messages"]) {
      if (key in record) return flattenContext(record[key]);
    }
    return Object.values(record).map(flattenContext).join("\n");
  }
  return value === null || value === undefined ? "" : String(value);
}

function extractSessions(row: Record<string, unknown>): { date?: string; turns: EvalTurn[] }[] | undefined {
  const rawSessions = row.haystack_sessions;
  if (!Array.isArray(rawSessions)) return undefined;
  const rawDates = Array.isArray(row.haystack_dates) ? row.haystack_dates : [];
  const sessions: { date?: string; turns: EvalTurn[] }[] = [];
  for (let i = 0; i < rawSessions.length; i++) {
    const sess = rawSessions[i];
    const date = typeof rawDates[i] === "string" ? (rawDates[i] as string) : undefined;
    if (!Array.isArray(sess)) continue;
    const turns: EvalTurn[] = [];
    for (const t of sess) {
      if (t && typeof t === "object") {
        const rec = t as Record<string, unknown>;
        const content = typeof rec.content === "string" ? rec.content.trim() : "";
        if (!content) continue;
        const role = typeof rec.role === "string" ? rec.role : undefined;
        turns.push({ role, content, date });
      }
    }
    if (turns.length > 0) sessions.push({ date, turns });
  }
  return sessions.length > 0 ? sessions : undefined;
}

function stratifiedSample(cases: EvalCase[], limit: number): EvalCase[] {
  if (limit >= cases.length) return cases;
  const groups = new Map<string, EvalCase[]>();
  for (const c of cases) {
    const key = c.questionType ?? "unknown";
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }
  if (groups.size <= 1) return cases.slice(0, limit);
  const buckets = [...groups.values()];
  const out: EvalCase[] = [];
  let idx = 0;
  while (out.length < limit) {
    let added = false;
    for (const b of buckets) {
      if (idx < b.length && out.length < limit) {
        out.push(b[idx]!);
        added = true;
      }
    }
    if (!added) break;
    idx++;
  }
  return out;
}

function loadLocomoCases(rows: Record<string, unknown>[]): EvalCase[] {
  const out: EvalCase[] = [];
  const categoryNames: Record<number, string> = {
    1: "multi-hop",
    2: "temporal",
    3: "open-domain",
    4: "single-hop",
    5: "adversarial",
  };
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri]!;
    const conv = (row.conversation && typeof row.conversation === "object" ? row.conversation : {}) as Record<string, unknown>;
    const qaList = Array.isArray(row.qa) ? (row.qa as Record<string, unknown>[]) : [];
    const sessions: { date?: string; turns: EvalTurn[] }[] = [];
    const contexts: string[] = [];
    for (let s = 1; s <= 100; s++) {
      const key = `session_${s}`;
      if (!(key in conv) || !Array.isArray(conv[key])) continue;
      const date = typeof conv[`session_${s}_date_time`] === "string" ? (conv[`session_${s}_date_time`] as string) : undefined;
      const turns: EvalTurn[] = [];
      for (const rawTurn of conv[key] as Record<string, unknown>[]) {
        const speaker = typeof rawTurn.speaker === "string" ? rawTurn.speaker : "user";
        const text = typeof rawTurn.text === "string" ? rawTurn.text.trim() : "";
        if (!text) continue;
        turns.push({ role: "user", content: `${speaker}: ${text}`, date });
      }
      if (turns.length > 0) {
        sessions.push({ date, turns });
        contexts.push(turns.map((t) => t.content).join("\n"));
      }
    }
    for (let qi = 0; qi < qaList.length; qi++) {
      const qa = qaList[qi]!;
      const question = typeof qa.question === "string" ? qa.question : "";
      const answer = qa.answer !== undefined && qa.answer !== null ? String(qa.answer) : "";
      if (!question || !answer || contexts.length === 0) continue;
      const catNum = typeof qa.category === "number" ? qa.category : undefined;
      out.push({
        id: `${String(row.sample_id ?? `locomo${ri}`)}_q${qi + 1}`,
        question,
        answer,
        questionType: catNum !== undefined ? (categoryNames[catNum] ?? `cat-${catNum}`) : "unknown",
        contexts,
        sessions,
      });
    }
  }
  return out;
}

function loadCases(suite: string, data: string | undefined): EvalCase[] {
  if (suite === "fixture") return FIXTURE_CASES;
  if (suite !== "longmemeval-s" && suite !== "longmemeval-mini" && suite !== "locomo" && suite !== "file") {
    throw new Error(`unknown suite "${suite}" (expected fixture, longmemeval-s, longmemeval-mini, locomo or file)`);
  }
  if (!data) {
    throw new Error(
      `suite "${suite}" needs --data <path>: download the dataset yourself (check its license), ` +
        `convert it to JSONL lines of {question, answer, contexts}, and pass the path. The harness never downloads.`,
    );
  }
  if (!existsSync(data)) throw new Error(`eval data file not found: ${data}`);
  const text = readFileSync(data, "utf8").trim();
  const rows: Record<string, unknown>[] = text.startsWith("[")
    ? (JSON.parse(text) as Record<string, unknown>[])
    : text.split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
  if (suite === "locomo") {
    const locomo = loadLocomoCases(rows);
    if (locomo.length === 0) throw new Error(`locomo data file ${data} contains no valid qa cases`);
    return locomo;
  }
  const cases: EvalCase[] = rows.map((row, index) => {
    const id = String(row.question_id ?? row.id ?? `q${index + 1}`);
    const question = typeof row.question === "string" ? row.question : "";
    const answer = String(row.answer ?? row.gold ?? row.expected ?? "");
    const questionType = typeof row.question_type === "string" ? row.question_type : undefined;
    const questionDate = typeof row.question_date === "string" ? row.question_date : undefined;
    const sessions = extractSessions(row);
    const rawContexts = row.contexts ?? row.haystack_sessions ?? row.haystack ?? row.documents ?? (row.context ? [row.context] : []);
    const contexts = (Array.isArray(rawContexts) ? rawContexts : [rawContexts]).map(flattenContext).filter((c) => c.length > 0);
    if (!question || !answer || contexts.length === 0) {
      throw new Error(`eval case ${id} (line ${index + 1}) needs question, answer and at least one context`);
    }
    return { id, question, answer, questionType, questionDate, contexts, sessions };
  });
  if (cases.length === 0) throw new Error(`eval data file ${data} contains no cases`);
  return cases;
}

function extractiveAnswer(question: string, context: string): string {
  const sentences = context.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
  if (sentences.length === 0) return "";
  const qWords = new Set(contentWords(question));
  let best = sentences[0] as string;
  let bestScore = -1;
  for (const sentence of sentences) {
    const words = new Set(contentWords(sentence));
    let shared = 0;
    for (const w of qWords) if (words.has(w)) shared++;
    if (shared > bestScore) {
      bestScore = shared;
      best = sentence;
    }
  }
  return best;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)] as number;
}

type AnswerRecord = {
  id: string;
  questionType?: string;
  system: SystemName;
  question: string;
  answer: string;
  gold: string;
  correct: boolean;
  goldInContext: boolean;
  tokens: number;
  latencyMs: number;
  retrievalMs: number;
  costUsd: number | null;
  contextPreview: string;
};

type EvalConfig = {
  answerer: "extractive" | "openai";
  judge: "containment" | "openai";
  model: string;
  baseUrl: string;
  apiKey: string | null;
  provider?: ProviderName;
};

type ProviderName = "openrouter" | "groq" | "gemini" | "deepseek" | "openai" | "vastai";

const PROVIDER_DEFAULTS: Record<ProviderName, { baseUrl: string; model: string; keyEnv: string }> = {
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "meta-llama/llama-3.1-8b-instruct:free", keyEnv: "OPENROUTER_API_KEY" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.1-8b-instant", keyEnv: "GROQ_API_KEY" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.0-flash", keyEnv: "GEMINI_API_KEY" },
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-chat", keyEnv: "DEEPSEEK_API_KEY" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", keyEnv: "OPENAI_API_KEY" },
  vastai: { baseUrl: "http://localhost:8000/v1", model: "Qwen/Qwen2.5-7B-Instruct", keyEnv: "VASTAI_API_KEY" },
};

function detectProvider(): ProviderName | null {
  const p = (process.env.LUMIND_EVAL_PROVIDER ?? "").toLowerCase().trim();
  if (p in PROVIDER_DEFAULTS) return p as ProviderName;
  const url = (process.env.LUMIND_EVAL_BASE_URL ?? "").toLowerCase();
  if (url.includes("openrouter.ai")) return "openrouter";
  if (url.includes("groq.com")) return "groq";
  if (url.includes("googleapis.com")) return "gemini";
  if (url.includes("deepseek.com")) return "deepseek";
  if (url.includes("api.openai.com")) return "openai";
  // fallback: first provider with a key
  for (const name of ["openrouter", "groq", "gemini", "deepseek", "openai"] as const) {
    if (process.env[PROVIDER_DEFAULTS[name].keyEnv]) return name;
  }
  return null;
}

function pickApiKey(baseUrl: string): string | null {
  const explicit = process.env.LUMIND_EVAL_API_KEY ?? process.env.OPENAI_API_KEY;
  const provider = detectProvider();
  if (provider) {
    const byProvider = process.env[PROVIDER_DEFAULTS[provider].keyEnv];
    if (byProvider) return byProvider;
  }
  if (explicit) return explicit;
  const url = baseUrl.toLowerCase();
  if (url.includes("openrouter.ai")) return process.env.OPENROUTER_API_KEY ?? null;
  if (url.includes("groq.com")) return process.env.GROQ_API_KEY ?? null;
  if (url.includes("googleapis.com")) return process.env.GEMINI_API_KEY ?? null;
  if (url.includes("deepseek.com")) return process.env.DEEPSEEK_API_KEY ?? null;
  return process.env.OPENROUTER_API_KEY ?? process.env.GROQ_API_KEY ?? process.env.GEMINI_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? null;
}

function evalConfig(): EvalConfig {
  const answerer = (process.env.LUMIND_EVAL_ANSWERER ?? "extractive").toLowerCase();
  const judge = (process.env.LUMIND_EVAL_JUDGE ?? "containment").toLowerCase();
  const provider = detectProvider();
  const defaults = provider ? PROVIDER_DEFAULTS[provider] : null;
  const providerUpper = provider?.toUpperCase();
  const providerBase = providerUpper ? process.env[`${providerUpper}_BASE_URL`] : undefined;
  const providerModel = providerUpper ? process.env[`${providerUpper}_MODEL`] : undefined;
  // When a provider is explicitly selected, prefer its per-provider settings/defaults over generic vars.
  const explicitProvider = (process.env.LUMIND_EVAL_PROVIDER ?? "").toLowerCase().trim() in PROVIDER_DEFAULTS;
  const baseUrl = (explicitProvider ? (providerBase ?? defaults?.baseUrl ?? process.env.LUMIND_EVAL_BASE_URL) : (process.env.LUMIND_EVAL_BASE_URL ?? providerBase ?? defaults?.baseUrl) ?? "https://api.openai.com/v1").replace(/\/$/, "");
  return {
    answerer: answerer === "openai" ? "openai" : "extractive",
    judge: judge === "openai" ? "openai" : "containment",
    model: explicitProvider ? (providerModel ?? defaults?.model ?? process.env.LUMIND_EVAL_MODEL ?? "gpt-4o-mini") : (process.env.LUMIND_EVAL_MODEL ?? providerModel ?? defaults?.model ?? "gpt-4o-mini"),
    baseUrl,
    apiKey: pickApiKey(baseUrl),
  };
}

const deadProviders = new Set<string>();

async function callChat(config: EvalConfig, messages: { role: string; content: string }[]): Promise<string> {
  if (!config.apiKey) throw new Error("missing API key");
  const res = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ model: config.model, temperature: 0, messages }),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  const json = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
  return json.choices?.[0]?.message?.content?.trim() ?? "";
}

function configForProvider(name: ProviderName): EvalConfig {
  const answerer = (process.env.LUMIND_EVAL_ANSWERER ?? "extractive").toLowerCase();
  const judge = (process.env.LUMIND_EVAL_JUDGE ?? "containment").toLowerCase();
  const defaults = PROVIDER_DEFAULTS[name];
  const upper = name.toUpperCase();
  const baseUrl = (process.env[`${upper}_BASE_URL`] ?? defaults.baseUrl).replace(/\/$/, "");
  const model = process.env[`${upper}_MODEL`] ?? defaults.model;
  const apiKey = process.env[defaults.keyEnv] ?? process.env.LUMIND_EVAL_API_KEY ?? null;
  return {
    answerer: answerer === "openai" ? "openai" : "extractive",
    judge: judge === "openai" ? "openai" : "containment",
    model,
    baseUrl,
    apiKey,
    provider: name,
  };
}

function configsForRun(): EvalConfig[] {
  const raw = (process.env.LUMIND_EVAL_PROVIDER ?? "").toLowerCase().trim();
  const names: ProviderName[] = (raw === "all" || raw === "auto" || raw === "")
    ? (["openrouter", "groq", "gemini", "deepseek", "openai"] as ProviderName[]).filter((n) => !!process.env[PROVIDER_DEFAULTS[n].keyEnv])
    : raw.split(",").map((s) => s.trim()).filter((p): p is ProviderName => p in PROVIDER_DEFAULTS);
  const cfgs = names.map(configForProvider).filter((c) => c.apiKey);
  return cfgs.length ? cfgs : [evalConfig()];
}

async function withFallback<T>(fn: (config: EvalConfig) => Promise<T>): Promise<T> {
  const cfgs = configsForRun().filter((c) => !deadProviders.has(c.provider));
  const list = cfgs.length ? cfgs : configsForRun();
  let lastErr: unknown = null;
  for (const config of list) {
    try {
      return await fn(config);
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/\b(401|403|404|invalid_request_error|model_not_found|does not exist|no access)\b/i.test(msg)) deadProviders.add(config.provider);
      console.error(`eval fallback: ${config.provider} failed (${msg.slice(0, 180)})`);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function llmAnswer(_config: EvalConfig, question: string, context: string, style?: AnswerStyle): Promise<string> {
  let systemPrompt: string;
  if (style) {
    const resolved = resolveAnswerStyle(question, style);
    systemPrompt = answerStyleSystemPrompt(resolved);
  } else if (process.env.LUMIND_EVAL_PREF_MODE === "1") {
    systemPrompt = "Answer the question using the provided context. Be concise and factual. Give the specific value/name/number asked for (summing/counting items explicitly when asked). For open-ended recommendation or advice questions, tailor a brief suggestion directly to the user's preferences and history in the context instead of saying unknown. Only say \"unknown\" if the context contains nothing relevant.";
  } else {
    systemPrompt = answerStyleSystemPrompt("factual");
  }
  return withFallback((config) => callChat(config, [
    { role: "system", content: systemPrompt },
    { role: "user", content: `Context:\n${context}\n\nQuestion: ${question}\nAnswer:` },
  ]));
}

function goldVariants(gold: string): string[] {
  const variants = new Set<string>();
  const primary = gold.split(/\.\s+(?=[^\n]*also acceptable)/i)[0]?.trim() ?? gold.trim();
  if (primary) variants.add(primary);
  const altMatch = gold.match(/(\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours))\s*\(including/i);
  if (altMatch?.[1]) variants.add(altMatch[1].trim());
  if (gold.trim()) variants.add(gold.trim());
  return [...variants];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function checkGoldInContext(gold: string, context: string): boolean {
  const ctxNorm = normalize(context);
  for (const variant of goldVariants(gold)) {
    const gNorm = normalize(variant);
    if (!gNorm) continue;
    if (/^\d+(?:\.\d+)?$/.test(gNorm)) {
      if (new RegExp(`\\b${escapeRe(gNorm)}\\b`).test(ctxNorm)) return true;
      continue;
    }
    if (ctxNorm.includes(gNorm)) return true;
    const gTokens = gNorm.split(/\s+/).filter((w) => w.length > 2);
    if (gTokens.length >= 2 && gTokens.filter((w) => new RegExp(`\\b${escapeRe(w)}\\b`).test(ctxNorm)).length / gTokens.length >= 0.8) {
      return true;
    }
  }
  return false;
}

async function judgeCorrect(config: EvalConfig, question: string, gold: string, answer: string): Promise<boolean> {
  const ansNorm = normalize(answer);
  if (config.judge !== "openai") {
    if (!ansNorm || ansNorm === "unknown") return false;
    const firstSentence = normalize(answer.split(/(?<=[.!?])\s+/)[0] ?? answer);
    for (const variant of goldVariants(gold)) {
      const goldNorm = normalize(variant);
      if (!goldNorm) continue;
      // Strict numeric consistency: if gold has numbers, ALL gold numbers must appear in the answer!
      const goldNums = goldNorm.match(/\d+(?:\.\d+)?/g) ?? [];
      const ansNums = ansNorm.match(/\d+(?:\.\d+)?/g) ?? [];
      if (goldNums.length > 0 && !goldNums.every((n) => ansNums.includes(n))) continue;

      if (firstSentence.includes(goldNorm)) return true;
      if (ansNorm.includes(goldNorm)) {
        // For "which ... X or Y" comparisons, reject if the first sentence explicitly picks a different option.
        if (/\bwhich\b.+\bor\b/i.test(question) && firstSentence && !firstSentence.includes(goldNorm)) {
          continue;
        }
        return true;
      }
      if (goldNorm.includes(ansNorm) && ansNorm.length >= 3) return true;
      if (goldNums.length > 0 && goldNums.every((n) => ansNums.includes(n))) {
        const goldWords = goldNorm.split(/\s+/).filter((w) => w.length > 3 && !/^\d/.test(w));
        const overlap = goldWords.filter((w) => ansNorm.includes(w)).length;
        if (overlap >= Math.min(2, goldWords.length) || goldWords.length === 0) return true;
      }
      if (goldNums.length === 0) {
        const goldTokens = goldNorm.split(/\s+/).filter((w) => w.length > 2);
        const ansTokens = new Set(ansNorm.split(/\s+/).filter((w) => w.length > 2));
        const hit = goldTokens.filter((w) => ansTokens.has(w)).length;
        if (goldTokens.length > 0 && hit / goldTokens.length >= 0.75) return true;
      }
    }
    return false;
  }
  const verdict = await withFallback((cfg) => callChat(cfg, [
    { role: "system", content: "You are a strict grader. Reply with YES if the model answer conveys the same factual answer as the gold answer, otherwise NO. Reply with only YES or NO." },
    { role: "user", content: `Question: ${question}\nGold answer: ${gold}\nModel answer: ${answer}\n\nIs the model answer correct given the gold answer? Reply YES or NO.` },
  ]));
  return verdict.trim().toUpperCase().startsWith("YES");
}

function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const units = text.split(/\n{2,}|\n/).map((s) => s.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = "";
  const flush = () => { const v = buf.trim(); if (v) chunks.push(v); buf = ""; };
  for (const u of units) {
    if (!buf) { buf = u; continue; }
    if ((buf + "\n" + u).length <= maxChars) buf = buf + "\n" + u;
    else {
      flush();
      if (u.length <= maxChars) buf = u;
      else {
        for (let i = 0; i < u.length; i += maxChars) {
          const part = u.slice(i, i + maxChars).trim();
          if (part) chunks.push(part);
        }
        buf = "";
      }
    }
  }
  flush();
  return chunks;
}

async function runSystem(system: SystemName, evalCase: EvalCase, config: EvalConfig, mode: EvalMode, answerStyle?: AnswerStyle, opts?: { decompose?: "auto"|"off"; rerank?: "off"|"auto"|"local"; embeddingModel?: string; distill?: boolean; observe?: boolean }): Promise<AnswerRecord> {
  // Latency covers only the answering phase (pack/recall + extraction/model), not
  // per-question client setup or ingestion, so systems stay comparable.
  let started = performance.now();
  let retrievalMs = 0;
  let context = "";
  let tokens = 0;
  const useStructured = mode === "structured" && Array.isArray(evalCase.sessions) && evalCase.sessions.length > 0;
  const effectiveQuestion = useStructured && evalCase.questionDate
    ? `[Current date: ${evalCase.questionDate}] ${evalCase.question}`
    : evalCase.question;

  if (system === "full-context") {
    if (useStructured && evalCase.sessions) {
      context = evalCase.sessions
        .map((s, si) => {
          const d = s.date ? ` (date: ${s.date})` : "";
          const body = s.turns.map((t) => `${t.role ?? "msg"}: ${t.content}`).join("\n");
          return `=== Session ${si + 1}${d} ===\n${body}`;
        })
        .join("\n\n");
    } else {
      context = evalCase.contexts.join("\n");
    }
    tokens = tokenEstimate(context);
  } else {
    const embed = (process.env.LUMIND_EVAL_EMBEDDING as any) || "auto";
    const distiller = opts?.distill && (process.env.LUMIND_EVAL_ANSWER_KEY || process.env.DEEPSEEK_API_KEY)
      ? createOpenAiDistiller({
          baseUrl: (process.env.LUMIND_EVAL_ANSWER_URL || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1"),
          apiKey: (process.env.LUMIND_EVAL_ANSWER_KEY || process.env.DEEPSEEK_API_KEY || ""),
          model: (process.env.LUMIND_EVAL_ANSWER_MODEL || "deepseek-chat"),
          maxFacts: 6,
          minConfidence: 0.55,
        })
      : undefined;
    const observer = opts?.observe && (process.env.LUMIND_EVAL_ANSWER_KEY || process.env.DEEPSEEK_API_KEY)
      ? createOpenAiSessionObserver({
          baseUrl: (process.env.LUMIND_EVAL_ANSWER_URL || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1").replace(/\/$/, ""),
          apiKey: (process.env.LUMIND_EVAL_ANSWER_KEY || process.env.DEEPSEEK_API_KEY || ""),
          model: (process.env.LUMIND_EVAL_ANSWER_MODEL || "deepseek-chat"),
        })
      : undefined;
    const lm = createLumind({
      dbPath: ":memory:",
      embedding: embed,
      ...(opts?.embeddingModel ? { embeddingModel: opts.embeddingModel } : {}),
      ...(opts?.rerank ? { reranker: opts.rerank } : {}),
      ...(distiller ? { memoryDistiller: distiller, distillLimits: { maxPerDay: 5000, maxPerWrite: 1, maxFactsPerMemory: 6, minConfidence: 0.55 } } : {}),
      ...(observer ? { sessionObserver: observer } : {}),
    });
    try {
      const maxChars = 1800;
      if (useStructured && evalCase.sessions) {
        let passageIdx = 0;
        for (const sess of evalCase.sessions) {
          passageIdx++;
          const parent = `${evalCase.id}:p${passageIdx}`;
          const parsedDate = parseReferenceDate(sess.date);
          const validAt = parsedDate ? parsedDate.toISOString() : undefined;
          const items: { content: string; role?: string }[] = [];
          for (const turn of sess.turns) {
            for (const part of splitLongText(turn.content, maxChars)) {
              items.push({ content: part, role: turn.role });
            }
          }
          const sourceMemoryIds: string[] = [];
          for (let i = 0; i < items.length; i++) {
            const it = items[i]!;
            const metadata: Record<string, unknown> = {
              passage: passageIdx,
              chunkParent: parent,
              chunkIndex: i,
              totalChunks: items.length,
            };
            if (sess.date) metadata.sessionDate = sess.date;
            if (it.role) metadata.role = it.role;
            const remembered = await lm.remember({ content: it.content, scope: { namespace: "eval" }, source: { kind: "chat" }, validAt, metadata });
            sourceMemoryIds.push(remembered.memory.id);
          }
          if (observer) {
            try {
              await lm.observeSession({
                sessionId: parent,
                turns: sess.turns.map((t) => ({ speaker: (t as { speaker?: string }).speaker ?? null, role: t.role ?? null, content: t.content })),
                referenceDate: sess.date ?? null,
                scope: { namespace: "eval" },
                sourceMemoryIds,
              });
            } catch { /* fail-closed: observation is optional evidence */ }
          }
        }
      } else {
        let passageIdx = 0;
        for (const passage of evalCase.contexts) {
          passageIdx++;
          const parent = `${evalCase.id}:p${passageIdx}`;
          const chunks = splitLongText(passage, maxChars);
          for (let i = 0; i < chunks.length; i++) {
            const metadata: Record<string, unknown> = { passage: passageIdx };
            if (chunks.length > 1) {
              metadata.chunkParent = parent;
              metadata.chunkIndex = i;
              metadata.totalChunks = chunks.length;
            }
            await lm.remember({ content: chunks[i]!, scope: { namespace: "eval" }, source: { kind: "document" }, metadata });
          }
        }
      }
      started = performance.now();
      if (system === "lumind") {
        const packed = await lm.pack({
          query: evalCase.question,
          scope: { namespace: "eval" },
          budgetTokens: PACK_BUDGET,
          k: 120,
          placement: (process.env.LUMIND_EVAL_PLACEMENT as any) || undefined,
          answerStyle,
          ...(opts?.decompose ? { decompose: opts.decompose } : {}),
          ...(opts?.rerank && opts.rerank !== "off" ? { rerank: true } : {}),
        });
        context = packed.context;
        tokens = packed.tokens;
      } else {
        const hits = await lm.recall({ query: evalCase.question, scope: { namespace: "eval" }, k: 5 });
        const parts: string[] = [];
        let used = 0;
        for (const h of hits) {
          const t = tokenEstimate(h.memory.content);
          if (used + t > PACK_BUDGET && parts.length > 0) break;
          parts.push(h.memory.content);
          used += t;
        }
        context = parts.join("\n");
        tokens = tokenEstimate(context);
      }
      retrievalMs = Math.round((performance.now() - started) * 10) / 10;
    } finally {
      lm.close();
    }
  }
  const answer = config.answerer === "openai"
    ? await llmAnswer(config, effectiveQuestion, context, answerStyle)
    : extractiveAnswer(evalCase.question, context);
  const latencyMs = Math.round((performance.now() - started) * 10) / 10;
  const correct = await judgeCorrect(config, evalCase.question, evalCase.answer, answer);
  const goldInContext = checkGoldInContext(evalCase.answer, context);
  return {
    id: evalCase.id,
    questionType: evalCase.questionType,
    system,
    question: evalCase.question,
    answer,
    gold: evalCase.answer,
    correct,
    goldInContext,
    tokens,
    latencyMs,
    retrievalMs,
    costUsd: null,
    contextPreview: context.length > 2000 ? `${context.slice(0, 2000)}…[truncated]` : context,
  };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const { suite, systems, out, data, limit, mode, stratified, answerStyle } = parsed;
  const allCases = loadCases(suite, data);
  const cases = limit ? (stratified ? stratifiedSample(allCases, limit) : allCases.slice(0, limit)) : allCases;
  const config = evalConfig();

  const probe = createLumind({
    dbPath: ":memory:",
    embedding: (process.env.LUMIND_EVAL_EMBEDDING as any) || "auto",
    ...(parsed.embeddingModel ? { embeddingModel: parsed.embeddingModel } : {}),
  });
  const embedding = probe.embeddingInfo();
  const tokenizer = probe.tokenizerInfo();
  probe.close();

  const rawContextTokens = cases.map((c) => {
    if (mode === "structured" && Array.isArray(c.sessions) && c.sessions.length > 0) {
      const joined = c.sessions
        .map((s, si) => {
          const d = s.date ? ` (date: ${s.date})` : "";
          const body = s.turns.map((t) => `${t.role ?? "msg"}: ${t.content}`).join("\n");
          return `=== Session ${si + 1}${d} ===\n${body}`;
        })
        .join("\n\n");
      return tokenEstimate(joined);
    }
    return tokenEstimate(c.contexts.join("\n"));
  });
  const meanRawContextTokens = Math.round(mean(rawContextTokens));

  const answersDir = join(out, "answers");
  const summaries: {
    system: SystemName;
    accuracy: number;
    correct: number;
    goldInContext: number;
    goldInContextRate: number;
    goldInContextButWrong: number;
    retrievalMiss: number;
    meanTokens: number;
    p95Tokens: number;
    p95LatencyMs: number;
    p95RetrievalMs: number;
    compressionRatio: number;
    byType: Record<string, { correct: number; total: number }>;
  }[] = [];
  for (const system of systems) {
    const records: AnswerRecord[] = [];
    for (let i = 0; i < cases.length; i++) {
      const evalCase = cases[i]!;
      const rec = await runSystem(system, evalCase, config, mode, answerStyle, {
        decompose: parsed.decompose,
        rerank: parsed.rerank,
        embeddingModel: parsed.embeddingModel,
        distill: parsed.distill,
        observe: parsed.observe,
      });
      records.push(rec);
      console.log(`  [${system} ${i + 1}/${cases.length}] ${evalCase.id} ${rec.correct ? "OK" : "XX"}/${rec.goldInContext ? "G" : "-"} ${rec.tokens}t ret=${rec.retrievalMs}ms tot=${rec.latencyMs}ms`);
    }
    mkdirSync(join(answersDir, system), { recursive: true });
    for (const record of records) {
      writeFileSync(join(answersDir, system, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
    }
    const correct = records.filter((r) => r.correct).length;
    const goldInContext = records.filter((r) => r.goldInContext).length;
    const goldInContextButWrong = records.filter((r) => !r.correct && r.goldInContext).length;
    const retrievalMiss = records.filter((r) => !r.correct && !r.goldInContext).length;
    const meanTok = Math.round(mean(records.map((r) => r.tokens)));
    const byType: Record<string, { correct: number; total: number }> = {};
    for (const r of records) {
      const key = r.questionType ?? "unknown";
      const cur = byType[key] ?? { correct: 0, total: 0 };
      cur.total += 1;
      if (r.correct) cur.correct += 1;
      byType[key] = cur;
    }
    summaries.push({
      system,
      accuracy: correct / records.length,
      correct,
      goldInContext,
      goldInContextRate: goldInContext / records.length,
      goldInContextButWrong,
      retrievalMiss,
      meanTokens: meanTok,
      p95Tokens: Math.round(p95(records.map((r) => r.tokens))),
      p95LatencyMs: p95(records.map((r) => r.latencyMs)),
      p95RetrievalMs: p95(records.map((r) => r.retrievalMs)),
      compressionRatio: meanTok > 0 ? Math.round((meanRawContextTokens / meanTok) * 10) / 10 : 0,
      byType,
    });
  }

  const fullCtxSummary = summaries.find((s) => s.system === "full-context");
  const baselineTokens = fullCtxSummary ? fullCtxSummary.meanTokens : meanRawContextTokens;
  for (const s of summaries) {
    s.compressionRatio = s.meanTokens > 0 ? Math.round((baselineTokens / s.meanTokens) * 10) / 10 : 0;
  }

  const answererLabel = config.answerer === "openai"
    ? `openai-compatible model ${config.model} (env-gated)`
    : "offline extractive stand-in (not an LLM)";
  const judgeLabel = config.judge === "openai" ? `LLM judge ${config.model}` : "strict numeric-aware containment";
  const costLabel = config.answerer === "openai" ? "not tracked (see provider)" : "n/a (offline)";

  const lines = [
    `# Lumind eval report - ${suite}`,
    "",
    `Generated: ${new Date().toISOString()}`,
    `Suite: \`${suite}\` | Mode: \`${mode}\` | Stratified: ${stratified} | Answer style: \`${answerStyle ?? "default"}\` | Questions: ${cases.length} | Budget: ${PACK_BUDGET} | Systems: ${systems.join(", ")}`,
    `Full-context baseline mean tokens: ${baselineTokens}${fullCtxSummary ? " (measured)" : " (estimated from raw input)"}`,
    `Embedder: ${embedding.provider}:${embedding.modelId} (${embedding.dimensions}d) | Tokenizer: ${tokenizer.id} (${tokenizer.exact ? "exact" : "estimate"})`,
    `Answerer: ${answererLabel} | Correctness: ${judgeLabel} | Cost: ${costLabel}`,
    "",
    "| System | Accuracy | Correct | Gold-in-ctx | In-ctx-wrong | Retr-miss | Mean tok | p95 tok | Compression | p95 retr (ms) | p95 total (ms) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...summaries.map(
      (r) => `| ${r.system} | ${r.accuracy.toFixed(3)} | ${r.correct}/${cases.length} | ${r.goldInContext}/${cases.length} (${(r.goldInContextRate * 100).toFixed(1)}%) | ${r.goldInContextButWrong} | ${r.retrievalMiss} | ${r.meanTokens} | ${r.p95Tokens} | ${r.compressionRatio}x | ${r.p95RetrievalMs} | ${r.p95LatencyMs} |`,
    ),
    "",
    "### Breakdown by question type",
    "",
    ...summaries.flatMap((r) => [
      `**${r.system}:** ` + Object.entries(r.byType).map(([k, v]) => `${k} ${v.correct}/${v.total}`).join(" | "),
    ]),
    "",
    suite === "fixture"
      ? "Fixture suite: synthetic smoke cases that verify harness plumbing. Not a quality claim - do not quote these numbers as benchmark results."
      : "Per-question files are in `answers/<system>/`. Full-context is the baseline to beat on accuracy; compare tokens, latency and cost alongside it.",
    "",
  ];
  mkdirSync(out, { recursive: true });
  const reportPath = join(out, "report.md");
  writeFileSync(reportPath, lines.join("\n"));
  console.log(`eval (${suite}, mode=${mode}, stratified=${stratified}): wrote ${reportPath}`);
  for (const s of summaries) {
    console.log(`  ${s.system}: accuracy ${s.accuracy.toFixed(3)} (${s.correct}/${cases.length}), gold-in-ctx ${s.goldInContext}/${cases.length}, in-ctx-wrong ${s.goldInContextButWrong}, retr-miss ${s.retrievalMiss}, mean ${s.meanTokens}t (p95 ${s.p95Tokens}t, ${s.compressionRatio}x vs ${baselineTokens}t), p95 retr ${s.p95RetrievalMs}ms, p95 total ${s.p95LatencyMs}ms`);
    console.log(`    by type: ${Object.entries(s.byType).map(([k, v]) => `${k} ${v.correct}/${v.total}`).join(" | ")}`);
  }
}

main().catch((err: unknown) => {
  console.error(`eval failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
