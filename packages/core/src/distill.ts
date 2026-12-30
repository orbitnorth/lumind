// Opt-in LLM atomic fact distillation on write.
//
// Zero network calls by default: Lumind never invokes an LLM unless the caller
// injects a `MemoryDistiller` callback into `createLumind()`. Raw turns remain
// untouched in the ledger; distilled facts are stored as linked child memories
// (`derived_from = parent.id`, edge relation `distilled_from`).

export type DistilledFact = {
  /** Self-contained atomic statement naming the person/entity and resolved date. */
  content: string;
  /** Optional memory kind override (default: "semantic"). */
  kind?: "episodic" | "semantic" | "procedural";
  /** Optional structured triple for memory_facts indexing. */
  subject?: string;
  predicate?: string;
  object?: string;
  /** Optional ISO date YYYY-MM-DD when the fact occurred or became valid. */
  eventDate?: string;
  /** Model confidence in [0, 1]. Facts below minConfidence are skipped. */
  confidence?: number;
};

export type MemoryDistillInput = {
  memoryId: string;
  content: string;
  /** Speaker role or source label when available (e.g. "user", "assistant"). */
  role?: string | null;
  /** Session or document timestamp ISO/string used to resolve relative dates. */
  referenceDate?: string | null;
  /** Optional immediately preceding turn for pronoun/question resolution. */
  previousTurn?: string | null;
};

export type MemoryDistiller = (input: MemoryDistillInput) => Promise<DistilledFact[]> | DistilledFact[];

export type DistillLimits = {
  /** Maximum distiller calls per remember() write. Default 1. */
  maxPerWrite?: number;
  /** Maximum distiller calls per calendar day (by client clock). Default 500. */
  maxPerDay?: number;
  /** Maximum child facts stored per raw memory. Default 6. */
  maxFactsPerMemory?: number;
  /** Minimum confidence threshold to persist a distilled fact. Default 0.55. */
  minConfidence?: number;
};

export const DISTILL_SYSTEM_PROMPT = `Extract crisp, self-contained atomic facts from the conversation turn below.
Rules:
- Return ONLY a JSON array of objects: [{"content": string, "subject"?: string, "predicate"?: string, "object"?: string, "eventDate"?: "YYYY-MM-DD", "confidence": number}]
- Make every "content" sentence standalone: replace pronouns ("I", "she", "they", "it") with the named speaker/entity when known, and resolve relative dates ("yesterday", "last week", "4 years ago") against Reference Date into exact YYYY-MM-DD dates when possible.
- Preserve concrete numbers, prices, durations, titles, locations, preferences, and state updates accurately.
- Return [] for pure greetings, filler, acknowledgments, or generic advice with no durable user/world fact.
- Do NOT invent facts not supported by the turn (or Previous Turn context).`;

export function parseDistilledFacts(
  raw: unknown,
  opts: { maxFacts?: number; minConfidence?: number } = {},
): DistilledFact[] {
  const maxFacts = Math.max(1, Math.min(20, opts.maxFacts ?? 6));
  const minConf = opts.minConfidence ?? 0.55;

  let arr: unknown = raw;
  if (typeof raw === "string") {
    const stripped = raw
      .trim()
      .replace(/^\`\`\`(?:json)?\s*/i, "")
      .replace(/\s*\`\`\`$/, "")
      .trim();
    if (!stripped) return [];
    const start = stripped.indexOf("[");
    const end = stripped.lastIndexOf("]");
    if (start < 0 || end <= start) return [];
    try {
      arr = JSON.parse(stripped.slice(start, end + 1));
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];

  const seen = new Set<string>();
  const out: DistilledFact[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const content = typeof rec.content === "string" ? rec.content.replace(/\s+/g, " ").trim() : "";
    if (content.length < 8 || content.length > 360) continue;
    const confidence = typeof rec.confidence === "number" && Number.isFinite(rec.confidence)
      ? Math.max(0, Math.min(1, rec.confidence))
      : 0.7;
    if (confidence < minConf) continue;
    const key = content.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const eventDate = typeof rec.eventDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec.eventDate.trim())
      ? rec.eventDate.trim()
      : undefined;
    const kind = rec.kind === "episodic" || rec.kind === "semantic" || rec.kind === "procedural"
      ? rec.kind
      : "semantic";
    out.push({
      content,
      kind,
      subject: typeof rec.subject === "string" && rec.subject.trim() ? rec.subject.trim().slice(0, 80) : undefined,
      predicate: typeof rec.predicate === "string" && rec.predicate.trim() ? rec.predicate.trim().slice(0, 60) : undefined,
      object: typeof rec.object === "string" && rec.object.trim() ? rec.object.trim().slice(0, 120) : undefined,
      eventDate,
      confidence,
    });
    if (out.length >= maxFacts) break;
  }
  return out;
}

export type OpenAiDistillerOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxFacts?: number;
  minConfidence?: number;
};

/**
 * Convenience OpenAI-compatible HTTP distiller factory (opt-in only).
 * Never instantiated unless the caller explicitly calls this function.
 */
export function createOpenAiDistiller(opts: OpenAiDistillerOptions): MemoryDistiller {
  const baseUrl = opts.baseUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 25_000;
  return async (input) => {
    const userPrompt = [
      input.referenceDate ? `Reference Date: ${input.referenceDate}` : null,
      input.role ? `Speaker Role: ${input.role}` : null,
      input.previousTurn ? `Previous Turn (context only, do not re-extract): ${input.previousTurn.slice(0, 500)}` : null,
      `Turn:\n${input.content.slice(0, 2000)}`,
    ].filter(Boolean).join("\n");

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0,
        messages: [
          { role: "system", content: DISTILL_SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`distiller HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = json.choices?.[0]?.message?.content ?? "";
    return parseDistilledFacts(text, { maxFacts: opts.maxFacts, minConfidence: opts.minConfidence });
  };
}
