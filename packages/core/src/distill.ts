// Opt-in LLM atomic fact distillation & session observational summaries.
//
// Zero network calls by default: Lumind never invokes an LLM unless the caller
// injects a `MemoryDistiller` (or calls `createOpenAiDistiller` /
// `createOpenAiSessionObserver`). Raw turns remain untouched in the ledger;
// distilled facts are linked child memories (`derived_from = parent.id`, edge
// relation `distilled_from`) and session observations link via
// `summarizes_session`.
//
// All relative dates are pre-resolved deterministically via UTC calendar math
// (`extractEvidenceSignals`) and injected into prompts so LLMs NEVER hallucinate
// weekday or calendar arithmetic.

import { extractEvidenceSignals, normalizeRelativeDate } from "./evidence.ts";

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
  /** Optional pre-computed UTC relative date mappings (copied verbatim by LLM). */
  resolvedDates?: { raw: string; date: string }[];
};

export type MemoryDistiller = (input: MemoryDistillInput) => Promise<DistilledFact[]> | DistilledFact[];

export type SessionObservationInput = {
  sessionId: string;
  /** Ordered turns from a single conversation session. */
  turns: { speaker?: string | null; role?: string | null; content: string }[];
  /** Session timestamp string (e.g. "1:56 pm on 8 May, 2023" or "2023/05/08 (Mon) 10:00"). */
  referenceDate?: string | null;
  /** Optional pre-computed UTC relative date mappings across the session. */
  resolvedDates?: { raw: string; date: string }[];
};

export type SessionObserver = (input: SessionObservationInput) => Promise<string> | string;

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

const EXTRA_RELATIVE_DAY_RE = /\b(?:the\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+before\b|\b(?:last|this\s+past)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b|\b(?:the\s+)?week\s+before\b|\b(?:this\s+past\s+weekend|last\s+weekend)\b/gi;

/**
 * Compute deterministic UTC relative date anchors for a turn or session so
 * downstream LLMs copy exact dates verbatim instead of doing calendar math.
 */
export function collectResolvedDateAnchors(text: string, referenceDate?: string | null): { raw: string; date: string }[] {
  if (!referenceDate) return [];
  const seen = new Set<string>();
  const out: { raw: string; date: string }[] = [];
  const add = (raw: string, date: string | null) => {
    if (!date) return;
    const key = raw.toLowerCase().replace(/\s+/g, " ").trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ raw: key, date });
  };
  const sig = extractEvidenceSignals(text, referenceDate);
  for (const r of sig.resolvedRefs) add(r.raw, r.date);
  for (const m of text.matchAll(EXTRA_RELATIVE_DAY_RE)) {
    const phrase = m[0]!;
    const wd = (m[1] ?? m[2])?.toLowerCase();
    if (wd) {
      add(phrase, normalizeRelativeDate(`last ${wd}`, referenceDate));
    } else if (/weekend/i.test(phrase)) {
      // Anchor "last weekend" to the previous Saturday..Sunday range computed in UTC.
      const sat = normalizeRelativeDate("last saturday", referenceDate);
      const sun = normalizeRelativeDate("last sunday", referenceDate);
      if (sat && sun) add(phrase, `${sat} to ${sun}`);
    } else if (/week\s+before/i.test(phrase)) {
      add(phrase, normalizeRelativeDate("last week", referenceDate));
    }
  }
  return out.slice(0, 12);
}

export const DISTILL_SYSTEM_PROMPT = `Extract crisp, self-contained atomic facts from the conversation turn below.
Rules:
- Return ONLY a JSON array of objects: [{"content": string, "subject"?: string, "predicate"?: string, "object"?: string, "eventDate"?: "YYYY-MM-DD", "confidence": number}]
- Make every "content" sentence standalone: replace pronouns ("I", "she", "they", "it") with the named speaker/entity when known.
- NEVER calculate calendar or weekday math yourself. When "Pre-computed dates" are provided, copy those exact YYYY-MM-DD dates verbatim. If a relative phrase is not listed, keep the original wording with the Reference Date instead of guessing a date.
- Preserve concrete numbers, prices, durations, book/movie/event titles, locations, preferences, relationship/life facts, and state updates accurately.
- Return [] for pure greetings, filler, acknowledgments, or generic advice with no durable user/world fact.
- Do NOT invent facts not supported by the turn (or Previous Turn context).`;

export const SESSION_OBSERVATION_SYSTEM_PROMPT = `Write a compact, lossless observational memory of this conversation session.
Rules:
- Output concise semicolon-packed bullet points (starting with "- "), targeting 200-320 words total (do NOT omit concrete facts to stay short; skip only greetings/small talk).
- Name the exact person on every bullet (never ambiguous "I", "she", "he", "they").
- Pack related facts per bullet using semicolons (e.g. "- Melanie: runs to de-stress; camps in mountains/beach/forest; pottery class (2023-05-07); swims with kids.").
- ALWAYS preserve:
  * Home country/origin, moves, family, relationship status (e.g. single/married), pets, kids' interests
  * Every activity, hobby, sport, class, trip, camping spot, self-care/de-stress habit
  * Every event attended/planned/spoken at (e.g. school speech, pride parade, support group, mentoring, adoption meeting), volunteer work, summer plans
  * Every exact title of book/movie/show/art/product, brand, price, quantity, duration, quote, symbol/meaning
  * Career/education/goals, beliefs/religion, personality traits, emotional reactions (e.g. "roadtrip went badly/scared"), and state updates (mark "NEW:")
- NEVER calculate calendar or weekday math yourself. Copy exact dates from "Pre-computed dates" verbatim; otherwise keep original phrase + Session Date.
- Strictly faithful: do NOT invent facts not stated.`;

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
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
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

function formatResolvedDateLine(anchors: { raw: string; date: string }[]): string | null {
  if (anchors.length === 0) return null;
  return `Pre-computed dates (COPY EXACTLY, do NOT recalculate weekdays): ${anchors.map((a) => `"${a.raw}"=${a.date}`).join(", ")}`;
}

/**
 * Convenience OpenAI-compatible HTTP distiller factory (opt-in only).
 * Pre-computes deterministic UTC relative dates before invoking the LLM.
 */
export function createOpenAiDistiller(opts: OpenAiDistillerOptions): MemoryDistiller {
  const baseUrl = opts.baseUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 25_000;
  return async (input) => {
    const anchors =
      input.resolvedDates && input.resolvedDates.length > 0
        ? input.resolvedDates
        : collectResolvedDateAnchors(input.content, input.referenceDate);
    const userPrompt = [
      input.referenceDate ? `Reference Date: ${input.referenceDate}` : null,
      formatResolvedDateLine(anchors),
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

/**
 * Convenience OpenAI-compatible HTTP session observer factory (opt-in only).
 * Condenses a full conversation session into dense, date-grounded bullet
 * observations while leaving raw session turns untouched in the ledger.
 */
export function createOpenAiSessionObserver(opts: Omit<OpenAiDistillerOptions, "maxFacts" | "minConfidence">): SessionObserver {
  const baseUrl = opts.baseUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 45_000;
  return async (input) => {
    const transcript = input.turns
      .map((t) => {
        const prefix = t.speaker ? `${t.speaker}: ` : t.role ? `${t.role}: ` : "";
        return `${prefix}${t.content.trim()}`;
      })
      .filter((line) => line.length > 0)
      .join("\n")
      .slice(0, 14_000);
    if (!transcript) return "";
    const anchors =
      input.resolvedDates && input.resolvedDates.length > 0
        ? input.resolvedDates
        : collectResolvedDateAnchors(transcript, input.referenceDate);
    const userPrompt = [
      input.referenceDate ? `Session Date: ${input.referenceDate}` : null,
      formatResolvedDateLine(anchors),
      `Transcript:\n${transcript}`,
    ].filter(Boolean).join("\n\n");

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
          { role: "system", content: SESSION_OBSERVATION_SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`observer HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = (json.choices?.[0]?.message?.content ?? "").trim();
    return text.slice(0, 2000);
  };
}
