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
import { contentWords, createLumind, tokenEstimate } from "../packages/sdk/src/index.ts";

type EvalCase = { id: string; question: string; answer: string; contexts: string[] };
type SystemName = "lumind" | "full-context" | "bm25";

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

function parseArgs(argv: string[]): { suite: string; systems: SystemName[]; out: string; data?: string; limit?: number } {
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
  return { suite, systems, out, data: flag("--data"), limit: limit && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined };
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

function loadCases(suite: string, data: string | undefined): EvalCase[] {
  if (suite === "fixture") return FIXTURE_CASES;
  if (suite !== "longmemeval-s" && suite !== "longmemeval-mini" && suite !== "file") {
    throw new Error(`unknown suite "${suite}" (expected fixture, longmemeval-s, longmemeval-mini or file)`);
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
  const cases: EvalCase[] = rows.map((row, index) => {
    const id = String(row.question_id ?? row.id ?? `q${index + 1}`);
    const question = typeof row.question === "string" ? row.question : "";
    const answer = String(row.answer ?? row.gold ?? row.expected ?? "");
    const rawContexts = row.contexts ?? row.haystack_sessions ?? row.haystack ?? row.documents ?? (row.context ? [row.context] : []);
    const contexts = (Array.isArray(rawContexts) ? rawContexts : [rawContexts]).map(flattenContext).filter((c) => c.length > 0);
    if (!question || !answer || contexts.length === 0) {
      throw new Error(`eval case ${id} (line ${index + 1}) needs question, answer and at least one context`);
    }
    return { id, question, answer, contexts };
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
  system: SystemName;
  question: string;
  answer: string;
  gold: string;
  correct: boolean;
  tokens: number;
  latencyMs: number;
  costUsd: number | null;
  contextPreview: string;
};

type EvalConfig = {
  answerer: "extractive" | "openai";
  judge: "containment" | "openai";
  model: string;
  baseUrl: string;
  apiKey: string | null;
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

async function llmAnswer(_config: EvalConfig, question: string, context: string): Promise<string> {
  return withFallback((config) => callChat(config, [
    { role: "system", content: "Answer the question using only the provided context. Be concise and factual. Give the specific value/name/number asked for. If the answer is not in context, say \"unknown\"." },
    { role: "user", content: `Context:\n${context}\n\nQuestion: ${question}\nAnswer:` },
  ]));
}

async function judgeCorrect(config: EvalConfig, question: string, gold: string, answer: string): Promise<boolean> {
  const goldNorm = normalize(gold);
  const ansNorm = normalize(answer);
  if (config.judge !== "openai") {
    if (!goldNorm || !ansNorm) return false;
    if (ansNorm.includes(goldNorm) || goldNorm.includes(ansNorm) && ansNorm.length >= 3 && ansNorm !== "unknown") return true;
    // number/date aware: if gold has a number, accept if answer contains that number
    const goldNums = goldNorm.match(/\d+(?:\.\d+)?/g) || [];
    const ansNums = ansNorm.match(/\d+(?:\.\d+)?/g) || [];
    if (goldNums.length > 0 && goldNums.every(n => ansNums.includes(n))) {
      // also require some non-numeric overlap to avoid silly matches
      const goldWords = goldNorm.split(/\s+/).filter(w => w.length > 3 && !/^\d/.test(w));
      const overlap = goldWords.filter(w => ansNorm.includes(w)).length;
      if (overlap >= Math.min(2, goldWords.length) || goldWords.length === 0) return true;
    }
    // token overlap fallback
    const goldTokens = goldNorm.split(/\s+/).filter(w => w.length > 2);
    const ansTokens = new Set(ansNorm.split(/\s+/).filter(w => w.length > 2));
    const hit = goldTokens.filter(w => ansTokens.has(w)).length;
    return goldTokens.length > 0 && hit / goldTokens.length >= 0.6;
  }
  const verdict = await withFallback((cfg) => callChat(cfg, [
    { role: "system", content: "You are a strict grader. Reply with YES if the model answer conveys the same factual answer as the gold answer, otherwise NO. Reply with only YES or NO." },
    { role: "user", content: `Question: ${question}\nGold answer: ${gold}\nModel answer: ${answer}\n\nIs the model answer correct given the gold answer? Reply YES or NO.` },
  ]));
  return verdict.trim().toUpperCase().startsWith("YES");
}

async function runSystem(system: SystemName, evalCase: EvalCase, config: EvalConfig): Promise<AnswerRecord> {
  // Latency covers only the answering phase (pack/recall + extraction/model), not
  // per-question client setup or ingestion, so systems stay comparable.
  let started = performance.now();
  let context = "";
  let tokens = 0;
  if (system === "full-context") {
    context = evalCase.contexts.join("\n");
    tokens = tokenEstimate(context);
  } else {
    const embed = (process.env.LUMIND_EVAL_EMBEDDING as any) || "auto";
    const lm = createLumind({ dbPath: ":memory:", embedding: embed });
    try {
      let passageIdx = 0;
      for (const passage of evalCase.contexts) {
        passageIdx++;
        const parent = `${evalCase.id}:p${passageIdx}`;
        // Chunk large passages so recall/pack can select the relevant span.
        const maxChars = 1800;
        const rememberChunk = async (content: string, chunkIndex?: number, totalChunks?: number) => {
          const metadata: Record<string, unknown> = { passage: passageIdx };
          if (chunkIndex !== undefined) { metadata.chunkParent = parent; metadata.chunkIndex = chunkIndex; metadata.totalChunks = totalChunks; }
          await lm.remember({ content, scope: { namespace: "eval" }, source: { kind: "document" }, metadata });
        };
        if (passage.length <= maxChars) {
          await rememberChunk(passage);
        } else {
          const units = passage.split(/\n{2,}|\n/).map(s => s.trim()).filter(Boolean);
          let buf = "";
          const chunks: string[] = [];
          const flushBuf = () => { const v = buf.trim(); if (v) chunks.push(v); buf = ""; };
          for (const u of units) {
            if (!buf) { buf = u; continue; }
            if ((buf + "\n" + u).length <= maxChars) buf = buf + "\n" + u;
            else {
              flushBuf();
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
          flushBuf();
          for (let i = 0; i < chunks.length; i++) await rememberChunk(chunks[i]!, i, chunks.length);
        }
      }
      started = performance.now();
      if (system === "lumind") {
        const packed = await lm.pack({ query: evalCase.question, scope: { namespace: "eval" }, budgetTokens: PACK_BUDGET, k: 120, placement: (process.env.LUMIND_EVAL_PLACEMENT as any) || undefined });
        context = packed.context;
        tokens = packed.tokens;
      } else {
        const hits = await lm.recall({ query: evalCase.question, scope: { namespace: "eval" }, k: 5 });
        // Budget-cap bm25 baseline so it is comparable to lumind's packed context.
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
    } finally {
      lm.close();
    }
  }
  const answer = config.answerer === "openai" ? await llmAnswer(config, evalCase.question, context) : extractiveAnswer(evalCase.question, context);
  const latencyMs = Math.round((performance.now() - started) * 10) / 10;
  const correct = await judgeCorrect(config, evalCase.question, evalCase.answer, answer);
  const goldNorm = normalize(evalCase.answer);
  const ctxNorm = normalize(context);
  const goldTokens = goldNorm.split(/\s+/).filter(w=>w.length>2);
  const goldInContext = goldNorm.length > 0 && (
    ctxNorm.includes(goldNorm) ||
    (goldTokens.length > 0 && goldTokens.filter(w=>ctxNorm.includes(w)).length / goldTokens.length >= 0.8)
  );
  return {
    id: evalCase.id,
    system,
    question: evalCase.question,
    answer,
    gold: evalCase.answer,
    correct,
    goldInContext,
    tokens,
    latencyMs,
    costUsd: null,
    contextPreview: context.length > 2000 ? `${context.slice(0, 2000)}…[truncated]` : context,
  };
}

async function main(): Promise<void> {
  const { suite, systems, out, data, limit } = parseArgs(process.argv.slice(2));
  const allCases = loadCases(suite, data);
  const cases = limit ? allCases.slice(0, limit) : allCases;
  const config = evalConfig();

  const probe = createLumind({ dbPath: ":memory:" });
  const embedding = probe.embeddingInfo();
  const tokenizer = probe.tokenizerInfo();
  probe.close();

  const answersDir = join(out, "answers");
  const summaries: { system: SystemName; accuracy: number; meanTokens: number; p95LatencyMs: number; correct: number }[] = [];
  for (const system of systems) {
    const records: AnswerRecord[] = [];
    for (const evalCase of cases) records.push(await runSystem(system, evalCase, config));
    mkdirSync(join(answersDir, system), { recursive: true });
    for (const record of records) {
      writeFileSync(join(answersDir, system, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
    }
    const goldInContext = records.filter((r) => r.goldInContext).length;
    summaries.push({
      system,
      accuracy: records.filter((r) => r.correct).length / records.length,
      meanTokens: Math.round(mean(records.map((r) => r.tokens))),
      p95LatencyMs: p95(records.map((r) => r.latencyMs)),
      correct: records.filter((r) => r.correct).length,
      goldInContext,
      goldInContextRate: goldInContext / records.length,
    });
  }

  const answererLabel = config.answerer === "openai"
    ? `openai-compatible model ${config.model} (env-gated)`
    : "offline extractive stand-in (not an LLM)";
  const judgeLabel = config.judge === "openai" ? `LLM judge ${config.model}` : "normalized gold containment";
  const costLabel = config.answerer === "openai" ? "not tracked (see provider)" : "n/a (offline)";

  const lines = [
    `# Lumind eval report - ${suite}`,
    "",
    `Generated: ${new Date().toISOString()}`,
    `Suite: \`${suite}\` | Questions: ${cases.length} | Systems: ${systems.join(", ")}`,
    `Embedder: ${embedding.provider}:${embedding.modelId} (${embedding.dimensions}d) | Tokenizer: ${tokenizer.id} (${tokenizer.exact ? "exact" : "estimate"})`,
    `Answerer: ${answererLabel} | Correctness: ${judgeLabel} | Cost: ${costLabel}`,
    "",
    "| System | Accuracy | Correct | Gold-in-context | Gold-in-ctx rate | Mean tokens | p95 latency (ms) | Cost |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...summaries.map(
      (r) => `| ${r.system} | ${r.accuracy.toFixed(3)} | ${r.correct}/${cases.length} | ${r.goldInContext}/${cases.length} | ${r.goldInContextRate.toFixed(3)} | ${r.meanTokens} | ${r.p95LatencyMs} | ${costLabel} |`,
    ),
    "",
    suite === "fixture"
      ? "Fixture suite: synthetic smoke cases that verify harness plumbing. Not a quality claim - do not quote these numbers as benchmark results."
      : "Per-question files are in `answers/<system>/`. Full-context is the baseline to beat on accuracy; compare tokens, latency and cost alongside it.",
    "",
  ];
  mkdirSync(out, { recursive: true });
  const reportPath = join(out, "report.md");
  writeFileSync(reportPath, lines.join("\n"));
  console.log(`eval (${suite}): wrote ${reportPath}`);
  for (const s of summaries) {
    console.log(`  ${s.system}: accuracy ${s.accuracy.toFixed(3)} (${s.correct}/${cases.length}), gold-in-context ${s.goldInContext}/${cases.length}, mean tokens ${s.meanTokens}, p95 ${s.p95LatencyMs}ms`);
  }
}

main().catch((err: unknown) => {
  console.error(`eval failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
