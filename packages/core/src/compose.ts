// Deterministic evidence composition and first-class answer style helpers.
//
// Zero LLM calls: inspects packed evidence blocks to compute verifiable
// currency sums, duration/numeric sums, calendar date differences, temporal
// ordering, conflict-aware latest-fact selection, and deduplicated candidate
// item lists. Every computed candidate cites exact `[E#]` source tags and
// carries a confidence level; downstream packers emit Computed Signals only
// when confidence is `"high"`.

import {
  aspectMatchScore,
  extractAttributeFacts,
  extractKeySentences,
  parseReferenceDate,
  planQuery,
  termMatchesText,
  type QueryPlan,
} from "./evidence.ts";

export type AnswerStyle =
  | "auto"
  | "strict"
  | "preference"
  | "compose"
  | "inference"
  | "factual"
  | "counting"
  | "temporal";
export type ResolvedAnswerStyle = Exclude<AnswerStyle, "auto">;
export type ComposeConfidence = "high" | "medium" | "low";

export type ComposableBlock = {
  refTag: string;
  text: string;
  date: string | null;
  role?: string | null;
  resolvedDates?: { raw: string; date: string }[];
};

export type ComposedEvidence = {
  kind:
    | "currency_sum"
    | "duration_sum"
    | "numeric_sum"
    | "date_diff"
    | "temporal_order"
    | "latest_fact"
    | "item_list"
    | "none";
  confidence: ComposeConfidence;
  summaryLines: string[];
  /** Computed numeric total when a sum, diff, or list extraction succeeded. */
  total?: number;
  unit?: string;
  /** Conflict explanation when a newer dated fact supersedes an older one. */
  conflictNote?: string;
  sources: string[];
};

const WORD_NUM: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

const NUM_WORD_ALT =
  "(?:\\d+(?:\\.\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)";

const APPROX_BEFORE_RE = /(?:~|\b(?:about|around|roughly|approx(?:imately)?|estimated|maybe|perhaps|nearly|almost|not\s+sure|close\s+to)\s+)$/i;
const UNCERTAIN_RANGE_RE = /\b\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*\d+(?:\.\d+)?\b/i;
const CURRENCY_RANGE_RE = /\$\s?\d[\d,.]*\s*(?:-|–|—|to)\s*\$?\s?\d/i;
const UNCERTAIN_SENT_RE = /\b(?:maybe|not\s+sure|estimated|i\s+think|probably|roughly)\b/i;
const UNRESOLVED_REL_RE = /\b(?:ago|last\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|earlier\s+(?:this|last)\s+(?:week|month|year)|yesterday|tomorrow|next\s+(?:week|month|year))\b/i;

/**
 * Detect the recommended downstream answer style from query phrasing.
 */
export function detectAnswerStyle(query: string): ResolvedAnswerStyle {
  const q = (query || "").trim();
  const plan = planQuery(q);
  if (
    /\b(?:suggest|recommend|recommendations?|advice|any (?:tips|ideas|suggestions)|what should i|where should i|how should i|help me (?:choose|pick|decide)|which .+ should i)\b/i.test(q) &&
    !/\b(?:did you (?:suggest|recommend)|you recommended|you suggested)\b/i.test(q)
  ) {
    return "preference";
  }
  if (plan.intent === "temporal_diff" || plan.intent === "temporal_order" || plan.intent === "temporal_when") {
    return "temporal";
  }
  if (plan.wantsCount || plan.intent === "count") {
    return "counting";
  }
  // Inferential / counterfactual / likelihood questions ("Would <person> ...?",
  // "What traits might <person> say ...?", "... likely be ...?").
  if (
    /^(?:would|could|might)\s+(?!i\b|you\b)\S/i.test(q) ||
    (/\b(?:what|how|where|which)\s+(?:[a-z']+\s+){0,3}(?:would|might)\b/i.test(q) && !/\b(?:would|might)\s+you\b/i.test(q)) ||
    /\b(?:likely\s+(?:be|to|yes|no)|probably|considered\s+(?:a|an|part))\b/i.test(q)
  ) {
    return "inference";
  }
  return "factual";
}

/**
 * Resolve `"auto"` (or pass through an explicit answer style).
 */
export function resolveAnswerStyle(query: string, requested?: AnswerStyle): ResolvedAnswerStyle {
  if (requested && requested !== "auto") return requested;
  return detectAnswerStyle(query);
}

/**
 * Consumer-ready system prompt guidance matching a resolved AnswerStyle.
 * Consumers can pass this straight to their model alongside `packed.context`.
 */
export function answerStyleSystemPrompt(style: ResolvedAnswerStyle): string {
  switch (style) {
    case "preference":
      return "Answer the question by tailoring a concise, helpful suggestion directly to the user's preferences, history, and constraints in the provided context. Only say \"unknown\" if the context contains nothing relevant.";
    case "compose":
      return "Answer the question using the provided context and any Computed Signals (verify each cited [E#] block). List distinct matching items or amounts without double-counting, compare normalized dates chronologically (oldest to newest), compute exact totals or differences step by step, and state the final answer concisely. Only say \"unknown\" if required evidence is missing.";
    case "counting":
      return "Answer the question using the provided context. List each distinct matching item or amount with its [E#] tag, avoid double-counting repeated mentions of the same item, compute the exact count or sum step by step, and state the final total concisely.";
    case "temporal":
      return "Answer the question using the provided context and dates. Compare normalized dates chronologically (oldest to newest), compute exact day/week/month differences carefully, and state the final answer concisely. If the required dates are missing, say \"unknown\".";
    case "inference":
      return "Answer the question using the provided context. For counterfactual, hypothetical, or likelihood questions, give a brief, evidence-grounded conclusion (such as likely yes/no or the best-supported inference) citing the relevant facts or [E#] tags. Only say \"unknown\" if the context contains nothing relevant.";
    case "strict":
    case "factual":
    default:
      return "Answer the question using only the provided context. Be concise and factual. Connect related clues across multiple [E#] blocks when needed, and list every distinct matching item mentioned across the context rather than stopping at the first one. Give the specific value, name, or number asked for. If the answer is not in context, say \"unknown\".";
  }
}

function parseAmount(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseWordOrNum(raw: string): number | null {
  const lower = raw.toLowerCase().trim();
  const n = WORD_NUM[lower] ?? Number(lower);
  return Number.isFinite(n) && n > 0 && n <= 1_000_000 ? n : null;
}

function localWords(sentence: string, matchIndex: number, matchLen: number): Set<string> {
  const start = Math.max(0, matchIndex - 32);
  const end = Math.min(sentence.length, matchIndex + matchLen + 32);
  const window = sentence.slice(start, end);
  const words = window
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !/^(?:that|this|with|from|were|have|been|about|some|more|also|just|they|them|their|really|very|great|made|paid|spent|cost|costs|bought|got|installed|which|where|when|recently|remember|actually|took|went|into|onto|then|after|before|there|here|your|mine|will|would|could|should)$/.test(w));
  return new Set(words);
}

function isSameItem(existing: { value: number; words: Set<string> }, value: number, words: Set<string>): boolean {
  if (Math.abs(existing.value - value) > 0.001) return false;
  let shared = 0;
  for (const w of words) if (existing.words.has(w)) shared++;
  return shared >= 2 || (Math.min(existing.words.size, words.size) <= 2 && shared >= 1);
}

function isApproxAround(text: string, matchIndex: number): boolean {
  const before = text.slice(Math.max(0, matchIndex - 22), matchIndex);
  return APPROX_BEFORE_RE.test(before);
}

function isRangeAround(text: string, matchIndex: number, matchLen: number): boolean {
  const win = text.slice(Math.max(0, matchIndex - 16), Math.min(text.length, matchIndex + matchLen + 16));
  return UNCERTAIN_RANGE_RE.test(win) || CURRENCY_RANGE_RE.test(win);
}

type DurationHit = {
  value: number;
  raw: string;
  index: number;
  approx: boolean;
  inRange: boolean;
};

const UNIT_ALIASES: Record<"hour" | "week" | "day" | "minute", string> = {
  hour: "(?:hours?|hrs?|hr)",
  week: "(?:weeks?|wks?|wk)",
  day: "(?:days?)",
  minute: "(?:minutes?|mins?|min)",
};

const TO_HOURS: Record<"hour" | "minute" | "day" | "week", number> = {
  minute: 1 / 60,
  hour: 1,
  day: 24,
  week: 168,
};

function extractUnitDurations(text: string, unitFamily: "hour" | "week" | "day" | "minute"): DurationHit[] {
  const out: DurationHit[] = [];
  const lower = text.toLowerCase();
  const occupied: [number, number][] = [];
  const isOccupied = (start: number, end: number) => occupied.some(([s, e]) => start < e && end > s);
  const claim = (start: number, end: number) => occupied.push([start, end]);

  // 1. Compound formats: "1h 30m", "2 hr 15 min", "2 hours and 30 minutes"
  if (unitFamily === "hour" || unitFamily === "minute") {
    const compoundRe = /\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|hr|h)\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|min|m)\b/gi;
    for (const m of lower.matchAll(compoundRe)) {
      const idx = m.index ?? 0;
      const hrs = Number(m[1]);
      const mins = Number(m[2]);
      if (!Number.isFinite(hrs) || !Number.isFinite(mins) || hrs < 0 || mins < 0) continue;
      const val = unitFamily === "hour" ? hrs + mins / 60 : hrs * 60 + mins;
      if (val <= 0 || val > 100_000) continue;
      claim(idx, idx + m[0].length);
      out.push({
        value: val,
        raw: m[0],
        index: idx,
        approx: isApproxAround(lower, idx),
        inRange: isRangeAround(lower, idx, m[0].length),
      });
    }
  }

  // 2. Special phrasing: "a week and a half" / "an hour and a half" / "half a(n) <unit>"
  if (unitFamily === "week") {
    for (const m of lower.matchAll(/\ba\s+(?:week|wk)\s+and\s+a\s+half\b/g)) {
      const idx = m.index ?? 0;
      claim(idx, idx + m[0].length);
      out.push({ value: 1.5, raw: m[0], index: idx, approx: isApproxAround(lower, idx), inRange: false });
    }
    for (const m of lower.matchAll(/\bhalf\s+a\s+(?:week|wk)\b/g)) {
      const idx = m.index ?? 0;
      claim(idx, idx + m[0].length);
      out.push({ value: 0.5, raw: m[0], index: idx, approx: isApproxAround(lower, idx), inRange: false });
    }
  }
  if (unitFamily === "hour") {
    for (const m of lower.matchAll(/\ban?\s+(?:hour|hr)\s+and\s+a\s+half\b/g)) {
      const idx = m.index ?? 0;
      claim(idx, idx + m[0].length);
      out.push({ value: 1.5, raw: m[0], index: idx, approx: isApproxAround(lower, idx), inRange: false });
    }
    for (const m of lower.matchAll(/\bhalf\s+an?\s+(?:hour|hr)\b/g)) {
      const idx = m.index ?? 0;
      claim(idx, idx + m[0].length);
      out.push({ value: 0.5, raw: m[0], index: idx, approx: isApproxAround(lower, idx), inRange: false });
    }
  }

  // 3. Standard & abbreviated units: "4 hours", "2.5 hrs", "two weeks", "3 wks", "15 mins"
  //    Also accept compact "2h" / "30m" when unitFamily matches.
  const alias = UNIT_ALIASES[unitFamily];
  const compactSuffix = unitFamily === "hour" ? "|h" : unitFamily === "minute" ? "|m" : "";
  const re = new RegExp(`\\b(${NUM_WORD_ALT})\\s*(?:${alias}${compactSuffix})\\b`, "gi");
  for (const m of lower.matchAll(re)) {
    const idx = m.index ?? 0;
    const end = idx + m[0].length;
    if (isOccupied(idx, end)) continue;
    // Require whitespace for word-numbers or short units to avoid accidental token hits like "a m"
    if (/^[a-z]+$/.test(m[1]!) && !/\s/.test(m[0])) continue;
    // Guard against time-of-day like "5m" only matching valid duration wording (skip "a.m."/"p.m.")
    if (/[ap]\.?\s*m\.?$/i.test(lower.slice(Math.max(0, idx - 2), end))) continue;
    const n = parseWordOrNum(m[1]!);
    if (!n || n > 10000) continue;
    // "N and a half"
    if (/^\s+and\s+a\s+half\b/i.test(lower.slice(end))) {
      claim(idx, end + 12);
      out.push({
        value: n + 0.5,
        raw: `${m[0]} and a half`,
        index: idx,
        approx: isApproxAround(lower, idx),
        inRange: isRangeAround(lower, idx, m[0].length + 12),
      });
      continue;
    }
    // Skip range start like "2-3 hours" -> flag range on the hit so caller downgrades confidence
    const prevSlice = lower.slice(Math.max(0, idx - 14), idx);
    const precededByRange = /\b\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*$/i.test(prevSlice);
    out.push({
      value: n,
      raw: m[0],
      index: idx,
      approx: isApproxAround(lower, idx),
      inRange: precededByRange || isRangeAround(lower, idx, m[0].length),
    });
  }

  // 4. Cross-unit conversion for mixed duration queries (e.g. "90 minutes" when asking total hours)
  if (unitFamily === "hour") {
    for (const m of lower.matchAll(/\b(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|min)\b/gi)) {
      const idx = m.index ?? 0;
      const end = idx + m[0].length;
      if (isOccupied(idx, end)) continue;
      const mins = Number(m[1]);
      if (!Number.isFinite(mins) || mins <= 0 || mins > 100_000) continue;
      claim(idx, end);
      out.push({
        value: (mins * TO_HOURS.minute) / TO_HOURS.hour,
        raw: m[0],
        index: idx,
        approx: isApproxAround(lower, idx),
        inRange: isRangeAround(lower, idx, m[0].length),
      });
    }
  } else if (unitFamily === "day") {
    for (const m of lower.matchAll(/\b(\d+(?:\.\d+)?)\s*(?:weeks?|wks?)\b/gi)) {
      const idx = m.index ?? 0;
      const end = idx + m[0].length;
      if (isOccupied(idx, end)) continue;
      const wks = Number(m[1]);
      if (!Number.isFinite(wks) || wks <= 0 || wks > 1000) continue;
      claim(idx, end);
      out.push({
        value: wks * 7,
        raw: m[0],
        index: idx,
        approx: isApproxAround(lower, idx),
        inRange: isRangeAround(lower, idx, m[0].length),
      });
    }
  }

  return out;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

function normalizeIsoDate(raw?: string | null): string | null {
  if (!raw) return null;
  const d = parseReferenceDate(raw);
  return d ? d.toISOString().slice(0, 10) : null;
}

function extractAllInlineDates(text: string, fallbackYear: number): string[] {
  const out = new Set<string>();
  for (const iso of text.matchAll(/\b(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})\b/g)) {
    const d = parseReferenceDate(`${iso[1]}-${iso[2]}-${iso[3]}`);
    if (d) out.add(d.toISOString().slice(0, 10));
  }
  for (const monthDay of text.matchAll(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/gi)) {
    const yr = monthDay[3] ?? String(fallbackYear);
    const d = parseReferenceDate(`${monthDay[1]} ${monthDay[2]}, ${yr}`);
    if (d) out.add(d.toISOString().slice(0, 10));
  }
  for (const slashMd of text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const m = Number(slashMd[1]);
    const day = Number(slashMd[2]);
    const yr = slashMd[3] ? (slashMd[3].length === 2 ? `20${slashMd[3]}` : slashMd[3]) : String(fallbackYear);
    if (m >= 1 && m <= 12 && day >= 1 && day <= 31) {
      const d = new Date(Date.UTC(Number(yr), m - 1, day));
      if (!Number.isNaN(d.getTime())) out.add(d.toISOString().slice(0, 10));
    }
  }
  return [...out];
}

function resolveBlockDate(block: ComposableBlock, aspectTerms?: string[]): { date: string | null; ambiguous: boolean } {
  const fallbackYear = block.date ? Number(block.date.slice(0, 4)) : new Date().getUTCFullYear();
  // 1. Check inline date near aspect-matching sentence first when multiple sentences exist.
  if (aspectTerms && aspectTerms.length > 0) {
    const sents = block.text.split(/(?<=[.!?])\s+|\n+/);
    for (const s of sents) {
      const sl = s.toLowerCase();
      if (!aspectTerms.some((t) => termMatchesText(sl, t))) continue;
      const inlines = extractAllInlineDates(s, fallbackYear);
      if (inlines.length === 1) return { date: inlines[0]!, ambiguous: false };
      if (inlines.length > 1) return { date: inlines[0]!, ambiguous: true };
      if (block.resolvedDates && block.resolvedDates.length > 0) {
        const hit = block.resolvedDates.find((r) => sl.includes(r.raw.toLowerCase()));
        if (hit) return { date: hit.date, ambiguous: false };
      }
      if (UNRESOLVED_REL_RE.test(sl)) return { date: null, ambiguous: true };
    }
  }
  // 2. Block-level inline dates (multiple distinct dates in one turn are ambiguous, e.g. order vs delivery).
  const inlines = extractAllInlineDates(block.text, fallbackYear);
  if (inlines.length === 1) return { date: inlines[0]!, ambiguous: false };
  if (inlines.length > 1) return { date: inlines[0]!, ambiguous: true };
  // 3. Resolved relative date.
  if (block.resolvedDates && block.resolvedDates.length === 1) {
    return { date: block.resolvedDates[0]!.date, ambiguous: false };
  }
  if (block.resolvedDates && block.resolvedDates.length > 1) {
    return { date: block.resolvedDates[0]!.date, ambiguous: true };
  }
  // 4. Unresolved relative phrase -> don't blindly assume session date.
  if (UNRESOLVED_REL_RE.test(block.text)) return { date: null, ambiguous: true };
  // 5. Session date.
  return { date: normalizeIsoDate(block.date), ambiguous: false };
}

const GENERIC_UNITS: { family: string; pattern: string }[] = [
  { family: "miles", pattern: "(?:miles?|mi)" },
  { family: "km", pattern: "(?:kilometers?|kilometres?|km)" },
  { family: "pages", pattern: "(?:pages?)" },
  { family: "chapters", pattern: "(?:chapters?)" },
  { family: "lbs", pattern: "(?:pounds?|lbs?|lb)" },
  { family: "kg", pattern: "(?:kilograms?|kg)" },
  { family: "calories", pattern: "(?:calories?|kcal)" },
  { family: "steps", pattern: "(?:steps?)" },
  { family: "episodes", pattern: "(?:episodes?)" },
  { family: "books", pattern: "(?:books?)" },
  { family: "cups", pattern: "(?:cups?)" },
  { family: "glasses", pattern: "(?:glasses?)" },
];

const VALUE_SIGNATURE_RE = /(?:\$\s?\d[\d,.]*|\b\d{1,2}:\d{2}\b|\b\d+(?:\.\d+)?\s*(?:days?|weeks?|wks?|months?|years?|hours?|hrs?|minutes?|mins?|%|km|miles?|lbs?|kg|oz|mg|ml)\b|\b\d+(?:[.,]\d+)?\b)/gi;

function isStateUpdateQuery(ql: string, plan: QueryPlan): boolean {
  if (plan.intent === "temporal_diff" || plan.intent === "temporal_order" || plan.intent === "count" || plan.wantsCount) {
    return false;
  }
  return /\b(?:current|currently|latest|most\s+recent|new\s+(?:address|job|role|title|plan|budget|limit|timeout|owner|manager|city|home|apartment|phone|email|best|record)|updated|update|moved\s+to|relocated|personal\s+best|best\s+time|still\s+(?:live|work|use|pay)|what\s+is\s+my|where\s+do\s+i\s+(?:live|work))\b/.test(ql);
}

/**
 * Deterministically compute candidate sums, numeric/duration totals, date
 * differences, temporal orderings, conflict-aware latest facts, or deduplicated
 * candidate item lists from already-packed evidence blocks.
 */
export function composeEvidence(query: string, blocks: readonly ComposableBlock[]): ComposedEvidence {
  const plan = planQuery(query);
  const ql = (query || "").toLowerCase();
  const userBlocks = blocks.filter((b) => b.role === "user");
  const pool = userBlocks.length >= 2 ? userBlocks : blocks;

  // 1. Currency sum ("how much total money", "total amount spent", "total cost")
  const wantsMoneySum =
    /\b(?:how much|total amount|total money|total cost|total spent|spent .+ total|in total)\b/.test(ql) &&
    /\b(?:spent|spend|money|cost|amount|paid|price|dollars?|expenses?|purchases?|budget)\b/.test(ql);
  if (wantsMoneySum) {
    const entries: { amount: number; raw: string; ref: string; words: Set<string> }[] = [];
    const seenExact = new Set<string>();
    let hasApprox = false;
    let hasRange = false;
    for (const b of pool) {
      const lower = b.text.toLowerCase();
      if (plan.coreTerms.length > 0 && !plan.coreTerms.some((t) => termMatchesText(lower, t))) continue;
      const sents = extractKeySentences(b.text, plan, 3);
      const scanTexts = sents.length > 0 ? sents : [b.text];
      for (const sent of scanTexts) {
        if (/\b(?:to|between)\s+\$\d/i.test(sent) && /%/.test(sent)) continue;
        if (CURRENCY_RANGE_RE.test(sent)) {
          hasRange = true;
          continue;
        }
        if (UNCERTAIN_SENT_RE.test(sent)) hasApprox = true;
        for (const m of sent.matchAll(/\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g)) {
          const val = parseAmount(m[1]!);
          if (!val) continue;
          const exactKey = `${val}|${b.refTag}`;
          if (seenExact.has(exactKey)) continue;
          const idx = m.index ?? 0;
          if (isApproxAround(sent, idx)) hasApprox = true;
          const words = localWords(sent, idx, m[0].length);
          if (entries.some((e) => isSameItem({ value: e.amount, words: e.words }, val, words))) continue;
          seenExact.add(exactKey);
          entries.push({ amount: val, raw: `$${fmtNum(val)}`, ref: b.refTag, words });
        }
      }
    }
    if (entries.length >= 2 && entries.length <= 12) {
      const total = Math.round(entries.reduce((s, e) => s + e.amount, 0) * 100) / 100;
      const expr = entries.map((e) => `${e.raw} [${e.ref}]`).join(" + ");
      const confidence: ComposeConfidence = hasRange ? "low" : hasApprox ? "medium" : "high";
      return {
        kind: "currency_sum",
        confidence,
        summaryLines: [`- Currency sum candidate (verify each item applies): ${expr} = $${total.toLocaleString("en-US")}`],
        total,
        unit: "USD",
        sources: [...new Set(entries.map((e) => e.ref))],
      };
    }
  }

  // 2. Duration sum ("how many hours/hrs/weeks/wks/days/minutes/mins in total/combined")
  const durUnitMatch = ql.match(
    /\bhow many\s+(hour|hours|hr|hrs|week|weeks|wk|wks|day|days|minute|minutes|min|mins)\b.*?\b(?:total|combined|altogether|all)\b|\b(?:total|combined)\s+(hour|hours|hr|hrs|week|weeks|wk|wks|day|days|minute|minutes|min|mins)\b/,
  );
  if (durUnitMatch && !/\b(?:between|before|after|passed|ago)\b/.test(ql)) {
    const rawUnit = (durUnitMatch[1] ?? durUnitMatch[2] ?? "").toLowerCase();
    const unitFamily: "hour" | "week" | "day" | "minute" = rawUnit.startsWith("h")
      ? "hour"
      : rawUnit.startsWith("w")
        ? "week"
        : rawUnit.startsWith("d")
          ? "day"
          : "minute";
    const entries: { value: number; raw: string; ref: string; words: Set<string> }[] = [];
    let hasApprox = false;
    let hasRange = false;
    for (const b of pool) {
      const lower = b.text.toLowerCase();
      if (plan.coreTerms.length > 0 && !plan.coreTerms.some((t) => termMatchesText(lower, t))) continue;
      if (UNCERTAIN_SENT_RE.test(lower)) hasApprox = true;
      for (const d of extractUnitDurations(b.text, unitFamily)) {
        if (d.inRange) {
          hasRange = true;
          continue;
        }
        if (d.approx) hasApprox = true;
        const words = localWords(b.text, d.index, d.raw.length);
        if (entries.some((e) => isSameItem({ value: e.value, words: e.words }, d.value, words))) continue;
        entries.push({ value: d.value, raw: `${fmtNum(d.value)} ${unitFamily}${d.value === 1 ? "" : "s"}`, ref: b.refTag, words });
      }
    }
    if (entries.length >= 2 && entries.length <= 12) {
      const total = Math.round(entries.reduce((s, e) => s + e.value, 0) * 100) / 100;
      const expr = entries.map((e) => `${e.raw} [${e.ref}]`).join(" + ");
      const confidence: ComposeConfidence = hasRange ? "low" : hasApprox ? "medium" : "high";
      return {
        kind: "duration_sum",
        confidence,
        summaryLines: [`- Duration sum candidate (verify each item applies): ${expr} = ${fmtNum(total)} ${unitFamily}${total === 1 ? "" : "s"}`],
        total,
        unit: `${unitFamily}s`,
        sources: [...new Set(entries.map((e) => e.ref))],
      };
    }
  }

  // 3. Generic numeric unit sum ("total miles", "how many pages in total", etc.)
  if (/\b(?:total|combined|altogether)\b/.test(ql) && !/\b(?:between|before|after|passed|ago)\b/.test(ql)) {
    for (const unit of GENERIC_UNITS) {
      const queryHasUnit = new RegExp(`\\b${unit.pattern}\\b`, "i").test(ql);
      if (!queryHasUnit) continue;
      const entries: { value: number; raw: string; ref: string; words: Set<string> }[] = [];
      let hasApprox = false;
      let hasRange = false;
      const unitRe = new RegExp(`\\b(${NUM_WORD_ALT})\\s+${unit.pattern}\\b`, "gi");
      for (const b of pool) {
        const lower = b.text.toLowerCase();
        if (plan.coreTerms.length > 0 && !plan.coreTerms.some((t) => termMatchesText(lower, t))) continue;
        if (UNCERTAIN_SENT_RE.test(lower)) hasApprox = true;
        for (const m of lower.matchAll(unitRe)) {
          const val = parseWordOrNum(m[1]!);
          if (!val) continue;
          const idx = m.index ?? 0;
          if (isRangeAround(lower, idx, m[0].length)) {
            hasRange = true;
            continue;
          }
          if (isApproxAround(lower, idx)) hasApprox = true;
          const words = localWords(lower, idx, m[0].length);
          if (entries.some((e) => isSameItem({ value: e.value, words: e.words }, val, words))) continue;
          entries.push({ value: val, raw: `${fmtNum(val)} ${unit.family}`, ref: b.refTag, words });
        }
      }
      if (entries.length >= 2 && entries.length <= 12) {
        const total = Math.round(entries.reduce((s, e) => s + e.value, 0) * 100) / 100;
        const expr = entries.map((e) => `${e.raw} [${e.ref}]`).join(" + ");
        const confidence: ComposeConfidence = hasRange ? "low" : hasApprox ? "medium" : "high";
        return {
          kind: "numeric_sum",
          confidence,
          summaryLines: [`- Numeric sum candidate (verify each item applies): ${expr} = ${fmtNum(total)} ${unit.family}`],
          total,
          unit: unit.family,
          sources: [...new Set(entries.map((e) => e.ref))],
        };
      }
      break;
    }
  }

  // 4. Calendar date difference ("how many days between/before/after X and Y")
  if (plan.intent === "temporal_diff" && plan.aspects.length >= 2) {
    const matched: { label: string; date: string; ref: string; ambiguous: boolean }[] = [];
    for (const aspect of plan.aspects.slice(0, 2)) {
      let bestBlock: ComposableBlock | null = null;
      let bestScore = 0;
      for (const b of pool) {
        const sc = aspectMatchScore(b.text.toLowerCase(), aspect);
        if (sc > bestScore) {
          bestScore = sc;
          bestBlock = b;
        }
      }
      if (!bestBlock || bestScore < 0.5) continue;
      const res = resolveBlockDate(bestBlock, aspect.terms);
      if (res.date) {
        matched.push({ label: aspect.label, date: res.date, ref: bestBlock.refTag, ambiguous: res.ambiguous });
      }
    }
    if (matched.length === 2) {
      const d1 = parseReferenceDate(matched[0]!.date);
      const d2 = parseReferenceDate(matched[1]!.date);
      if (d1 && d2) {
        const diffDays = Math.abs(Math.round((d2.getTime() - d1.getTime()) / 86_400_000));
        if (diffDays > 0 && diffDays <= 3650) {
          const confidence: ComposeConfidence = matched.some((m) => m.ambiguous) ? "medium" : "high";
          return {
            kind: "date_diff",
            confidence,
            summaryLines: [
              `- Date difference candidate: "${matched[0]!.label}" (${matched[0]!.date} [${matched[0]!.ref}]) vs "${matched[1]!.label}" (${matched[1]!.date} [${matched[1]!.ref}]) = ${diffDays} days (${diffDays + 1} days inclusive)`,
            ],
            total: diffDays,
            unit: "days",
            sources: [matched[0]!.ref, matched[1]!.ref],
          };
        }
      }
    }
  }

  // 5. Temporal ordering/selection ("which did I do first/latest/last")
  if (plan.intent === "temporal_order" && plan.aspects.length >= 2) {
    const matched: { label: string; date: string; ref: string; ts: number; ambiguous: boolean }[] = [];
    for (const aspect of plan.aspects.slice(0, 4)) {
      let bestBlock: ComposableBlock | null = null;
      let bestScore = 0;
      for (const b of pool) {
        const sc = aspectMatchScore(b.text.toLowerCase(), aspect);
        if (sc > bestScore) {
          bestScore = sc;
          bestBlock = b;
        }
      }
      if (!bestBlock || bestScore < 0.5) continue;
      const res = resolveBlockDate(bestBlock, aspect.terms);
      if (!res.date) {
        matched.push({ label: aspect.label, date: "", ref: bestBlock.refTag, ts: NaN, ambiguous: true });
        continue;
      }
      const parsed = parseReferenceDate(res.date);
      if (!parsed) continue;
      matched.push({ label: aspect.label, date: res.date, ref: bestBlock.refTag, ts: parsed.getTime(), ambiguous: res.ambiguous });
    }
    if (matched.length >= 2) {
      const anyMissingOrAmbig = matched.some((m) => m.ambiguous || !Number.isFinite(m.ts));
      const distinctDates = new Set(matched.map((m) => m.date).filter(Boolean));
      const allDistinct = distinctDates.size === matched.length;
      if (!anyMissingOrAmbig && allDistinct) {
        const sorted = [...matched].sort((a, b) => a.ts - b.ts);
        const chain = sorted.map((m) => `"${m.label}" (${m.date} [${m.ref}])`).join(" -> ");
        const first = sorted[0]!;
        const last = sorted[sorted.length - 1]!;
        return {
          kind: "temporal_order",
          confidence: "high",
          summaryLines: [
            `- Temporal order (oldest to newest): ${chain} | earliest: "${first.label}" [${first.ref}], latest: "${last.label}" [${last.ref}]`,
          ],
          sources: sorted.map((m) => m.ref),
        };
      }
      return {
        kind: "temporal_order",
        confidence: "low",
        summaryLines: [],
        sources: matched.map((m) => m.ref),
      };
    }
  }

  // 6. Conflict-aware latest-fact selection for state-update queries
  if (isStateUpdateQuery(ql, plan)) {
    // 6a. Exact attribute match via extractAttributeFacts
    type AttrObs = { key: string; object: string; sent: string; date: string; ts: number; ref: string };
    const attrObs: AttrObs[] = [];
    for (const b of pool) {
      const dStr = normalizeIsoDate(b.date);
      if (!dStr) continue;
      const d = parseReferenceDate(dStr);
      if (!d) continue;
      for (const f of extractAttributeFacts(b.text)) {
        const key = `${f.subject}|${f.predicate}`;
        const predNorm = f.predicate.replace(/_/g, " ");
        const fText = `${f.subject} ${predNorm} ${f.object} ${f.valueText}`.toLowerCase();
        const matchesPred =
          (f.predicate === "lives_in" && /\b(?:live|living|moved|move|relocat|address|city|home|based)\b/.test(ql)) ||
          (f.predicate === "works_at" && /\b(?:work|working|job|company|employer|joined)\b/.test(ql));
        if (!matchesPred && plan.coreTerms.length > 0 && !plan.coreTerms.some((t) => termMatchesText(fText, t))) continue;
        attrObs.push({ key, object: f.object, sent: f.valueText, date: dStr, ts: d.getTime(), ref: b.refTag });
      }
    }
    const byAttr = new Map<string, AttrObs[]>();
    for (const obs of attrObs) {
      const list = byAttr.get(obs.key) ?? [];
      list.push(obs);
      byAttr.set(obs.key, list);
    }
    for (const list of byAttr.values()) {
      if (list.length < 2) continue;
      list.sort((a, b) => a.ts - b.ts);
      const oldest = list[0]!;
      const newest = list[list.length - 1]!;
      if (newest.ts > oldest.ts && oldest.object.toLowerCase() !== newest.object.toLowerCase()) {
        const note = `Latest dated fact [${newest.date} | ${newest.ref}] supersedes earlier [${oldest.date} | ${oldest.ref}].`;
        return {
          kind: "latest_fact",
          confidence: "high",
          conflictNote: note,
          summaryLines: [
            `- Conflict-aware latest fact: [${newest.date} | ${newest.ref}] "${newest.sent}" supersedes earlier [${oldest.date} | ${oldest.ref}] "${oldest.sent}"`,
          ],
          sources: [newest.ref, oldest.ref],
        };
      }
    }

    // 6b. Concrete-value state-update fallback (e.g., personal best "27:12" -> "25:50")
    // Skip historical anecdotes ("last year", "years ago", "used to") so session
    // dates never elevate an older event over a newer one.
    const HISTORICAL_REF_RE = /\b(?:last\s+year|years?\s+ago|months?\s+ago|used\s+to|previously|back\s+in|once\s+did)\b/i;
    if (plan.coreTerms.length >= 2) {
      type ValObs = { sent: string; valSig: string; date: string; ts: number; ref: string; hits: number };
      const valObs: ValObs[] = [];
      const minHits = Math.min(3, plan.coreTerms.length);
      for (const b of pool) {
        const dStr = normalizeIsoDate(b.date);
        if (!dStr) continue;
        const d = parseReferenceDate(dStr);
        if (!d) continue;
        const sents = extractKeySentences(b.text, plan, 1);
        const sent = sents[0];
        if (!sent) continue;
        if (UNRESOLVED_REL_RE.test(sent) || HISTORICAL_REF_RE.test(sent)) continue;
        const sl = sent.toLowerCase();
        const hits = plan.coreTerms.filter((t) => termMatchesText(sl, t)).length;
        if (hits < minHits) continue;
        const vals = (sent.match(VALUE_SIGNATURE_RE) ?? []).map((v) => v.toLowerCase().trim());
        if (vals.length === 0) continue;
        valObs.push({ sent, valSig: vals.join("|"), date: dStr, ts: d.getTime(), ref: b.refTag, hits });
      }
      if (valObs.length >= 2) {
        valObs.sort((a, b) => a.ts - b.ts);
        const oldest = valObs[0]!;
        const newest = valObs[valObs.length - 1]!;
        if (newest.ts > oldest.ts && oldest.valSig !== newest.valSig) {
          const note = `Latest dated fact [${newest.date} | ${newest.ref}] supersedes earlier [${oldest.date} | ${oldest.ref}].`;
          return {
            kind: "latest_fact",
            confidence: "high",
            conflictNote: note,
            summaryLines: [
              `- Conflict-aware latest fact: [${newest.date} | ${newest.ref}] "${newest.sent}" supersedes earlier [${oldest.date} | ${oldest.ref}] "${oldest.sent}"`,
            ],
            sources: [newest.ref, oldest.ref],
          };
        }
      }
    }
  }

  // 7. Generic count / list extraction ("how many projects...", "list the X I mentioned")
  const wantsList =
    (/\b(?:list|name\s+all|enumerate)\b/.test(ql) ||
      (plan.intent === "count" && !/\bhow\s+much\b/.test(ql))) &&
    !/\b(?:between|before|after|passed|ago)\b/.test(ql);
  if (wantsList && plan.coreTerms.length > 0) {
    const items: { date: string; ref: string; sent: string; norm: string; role: string | null; hits: number }[] = [];
    const seenRef = new Set<string>();
    const seenNorm = new Set<string>();
    for (const b of pool) {
      if (b.role === "assistant") continue;
      if (seenRef.has(b.refTag)) continue;
      const sents = extractKeySentences(b.text, plan, 1);
      const sent = sents[0]?.trim();
      if (!sent || sent.endsWith("?") || sent.endsWith(":")) continue;
      const sl = sent.toLowerCase();
      const hits = plan.coreTerms.filter((t) => termMatchesText(sl, t)).length;
      if (hits === 0) continue;
      const norm = sl.replace(/[^a-z0-9]+/g, " ").trim();
      if (norm.length < 10 || seenNorm.has(norm)) continue;
      seenNorm.add(norm);
      seenRef.add(b.refTag);
      items.push({
        date: normalizeIsoDate(b.date) ?? "undated",
        ref: b.refTag,
        sent,
        norm,
        role: b.role ?? null,
        hits,
      });
    }
    if (items.length >= 2 && items.length <= 12) {
      items.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
      // Only high confidence when entries are concrete, distinct user/doc facts
      // without vague uncertain phrasing.
      const strongMatch = items.every((it) => it.hits >= 1 && (it.role === "user" || it.role === null));
      const noUncertainty = items.every((it) => !UNCERTAIN_SENT_RE.test(it.sent));
      const confidence: ComposeConfidence = strongMatch && noUncertainty ? "high" : "medium";
      const lines = [
        `- Candidate matching items (${items.length} entries — verify distinct items before counting):`,
        ...items.map((it, idx) => `  ${idx + 1}. [${it.date} | ${it.ref}] ${it.sent}`),
      ];
      return {
        kind: "item_list",
        confidence,
        summaryLines: lines,
        total: items.length,
        unit: "items",
        sources: items.map((it) => it.ref),
      };
    }
  }

  return { kind: "none", confidence: "low", summaryLines: [], sources: [] };
}
