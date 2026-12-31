// Deterministic evidence extraction, calendar-accurate relative temporal
// normalization, structured attribute fact extraction, and query planning.
//
// Everything runs locally with zero LLM calls and predictable latency.

export type ResolvedDateRef = {
  raw: string;
  date: string;
};

export type EvidenceSignals = {
  dates: string[];
  numbers: string[];
  entities: string[];
  timePhrases: string[];
  durations: string[];
  normalizedDates: string[];
  resolvedRefs: ResolvedDateRef[];
};

export type ExtractedAttributeFact = {
  kind: "attribute";
  subject: string;
  predicate: string;
  object: string;
  valueText: string;
  confidence: number;
};

export type QueryIntent =
  | "temporal_order"
  | "temporal_diff"
  | "temporal_when"
  | "count"
  | "comparison"
  | "factual";

export type QueryAspect = {
  label: string;
  raw: string;
  terms: string[];
};

export type QueryPlan = {
  intent: QueryIntent;
  coreTerms: string[];
  numbers: string[];
  aspects: QueryAspect[];
  wantsTime: boolean;
  wantsCount: boolean;
  wantsComparison: boolean;
  needsChronology: boolean;
  needsCoverage: boolean;
};

const WORD_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  couple: 2,
  few: 3,
  several: 4,
};

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const QUERY_STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "to", "of", "and", "or", "in", "on", "at", "for", "by", "with", "from",
  "that", "this", "it", "its", "as", "we", "you", "i", "me", "my", "our",
  "your", "they", "them", "their", "he", "she", "his", "her", "has", "have",
  "had", "do", "does", "did", "done", "not", "no", "never", "but", "if",
  "then", "than", "so", "just", "also", "can", "will", "would", "should",
  "could", "there", "here", "what", "when", "where", "which", "who", "whom",
  "whose", "why", "how", "many", "much", "long", "about", "into", "over",
  "under", "between", "during", "before", "after", "first", "last", "earlier",
  "later", "happened", "happen", "occur", "occurred", "event", "events",
  "device", "item", "items", "thing", "things", "take", "took", "taken",
  "get", "got", "gotten", "more", "most", "less", "least", "versus", "vs",
  "compared", "compare", "total", "number", "count", "passed", "pass",
  "ago", "time", "day", "days", "week", "weeks", "month", "months", "year",
  "years", "hour", "hours", "minute", "minutes", "date", "pair", "kind",
  "participate", "participated", "attend", "attended", "start", "started",
  "begin", "began", "finish", "finished", "complete", "completed", "set",
  "purchase", "purchased", "buy", "bought", "read", "reading", "using",
  "task", "tasks", "vehicle", "book", "books", "been", "very", "really",
  "some", "any", "all", "each", "both", "one", "two", "make", "made",
]);

const ENTITY_STOP = /^(I|The|A|An|And|But|Or|If|Then|When|Where|Which|What|Who|How|Why|My|Our|We|You|Your|It|Its|This|That|These|Those|On|In|At|For|To|Of|From|With|About|After|Before|During|While|Since|Until|Also|Just|Yes|No|Sure|Great|Okay|Ok|Thanks|Thank|Hello|Hi|Hey|Please|Here|There|However|Actually|Basically|Honestly|Currently|Recently|Yesterday|Today|Tomorrow|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|User|Assistant)$/i;

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Parse a timestamp or session date string into a UTC Date.
 * Supports ISO-8601, "YYYY/MM/DD (Mon) HH:mm", "MM/DD/YYYY", and "Month DD, YYYY".
 */
export function parseReferenceDate(input?: string | null): Date | null {
  if (!input || typeof input !== "string") return null;
  const s = input.trim();
  if (!s) return null;

  // YYYY/MM/DD (Optional Day) Optional HH:MM(:SS)
  const slashYmd = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:\s*\([A-Za-z]{3,9}\))?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (slashYmd) {
    const y = Number(slashYmd[1]);
    const mo = Number(slashYmd[2]) - 1;
    const day = Number(slashYmd[3]);
    const hh = Number(slashYmd[4] ?? 0);
    const mm = Number(slashYmd[5] ?? 0);
    const ss = Number(slashYmd[6] ?? 0);
    if (mo >= 0 && mo <= 11 && day >= 1 && day <= 31) {
      const d = new Date(Date.UTC(y, mo, day, hh, mm, ss));
      if (!Number.isNaN(d.getTime())) return d;
    }
  }

  // Month DD, YYYY
  const monthFirst = s.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))\b/i);
  if (monthFirst) {
    const mo = MONTHS[monthFirst[1]!.toLowerCase()];
    const day = Number(monthFirst[2]);
    const y = Number(monthFirst[3]);
    if (mo !== undefined && day >= 1 && day <= 31) {
      return new Date(Date.UTC(y, mo, day));
    }
  }

  // Optional "HH:MM am/pm on " + DD Month[,] YYYY (e.g. LoCoMo "1:56 pm on 8 May, 2023")
  const dayFirst = s.match(/(?:(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+)?\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?),?\s+(\d{4})\b/i);
  if (dayFirst) {
    let hh = dayFirst[1] ? Number(dayFirst[1]) : 0;
    const mm = dayFirst[2] ? Number(dayFirst[2]) : 0;
    const ampm = dayFirst[3]?.toLowerCase();
    if (ampm === "pm" && hh < 12) hh += 12;
    if (ampm === "am" && hh === 12) hh = 0;
    const day = Number(dayFirst[4]);
    const mo = MONTHS[dayFirst[5]!.toLowerCase()];
    const y = Number(dayFirst[6]);
    if (mo !== undefined && day >= 1 && day <= 31 && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      return new Date(Date.UTC(y, mo, day, hh, mm));
    }
  }

  const direct = new Date(s);
  if (!Number.isNaN(direct.getTime())) return direct;
  return null;
}

function addCalendarMonths(base: Date, deltaMonths: number): Date {
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth();
  const day = base.getUTCDate();
  const target = new Date(Date.UTC(y, m + deltaMonths, 1));
  const lastDayOfTargetMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDayOfTargetMonth));
  return target;
}

function addCalendarYears(base: Date, deltaYears: number): Date {
  return addCalendarMonths(base, deltaYears * 12);
}

/**
 * Resolve a relative date phrase against a reference timestamp using
 * calendar-accurate UTC arithmetic.
 */
export function normalizeRelativeDate(phrase: string, refIso?: string | null): string | null {
  const ref = parseReferenceDate(refIso);
  if (!ref) return null;
  const base = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate()));
  const dayMs = 24 * 60 * 60 * 1000;
  const p = phrase.toLowerCase().trim().replace(/\s+/g, " ");

  if (p === "yesterday") return isoDate(new Date(base.getTime() - dayMs));
  if (p === "today" || p === "this morning" || p === "tonight") return isoDate(base);
  if (p === "tomorrow") return isoDate(new Date(base.getTime() + dayMs));
  if (p === "last week") return isoDate(new Date(base.getTime() - 7 * dayMs));
  if (p === "next week") return isoDate(new Date(base.getTime() + 7 * dayMs));
  if (p === "last month") return isoDate(addCalendarMonths(base, -1));
  if (p === "next month") return isoDate(addCalendarMonths(base, 1));
  if (p === "last year") return isoDate(addCalendarYears(base, -1));
  if (p === "next year") return isoDate(addCalendarYears(base, 1));
  if (p === "half a year ago") return isoDate(addCalendarMonths(base, -6));

  const lastWd = p.match(/^last\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/);
  if (lastWd) {
    const target = WEEKDAYS[lastWd[1]!]!;
    const cur = base.getUTCDay();
    const diff = (cur - target + 7) % 7 || 7;
    return isoDate(new Date(base.getTime() - diff * dayMs));
  }

  const countToken = "(?:\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|a\\s+couple\\s+of|couple\\s+of|a\\s+few|few|several)";
  const agoRe = new RegExp(`(?:about\\s+|around\\s+|almost\\s+|nearly\\s+)?(${countToken})\\s+(day|days|week|weeks|month|months|year|years)\\s+ago`);
  const mAgo = p.match(agoRe);
  if (mAgo) {
    const rawNum = mAgo[1]!.replace(/^a\s+/, "").replace(/\s+of$/, "").trim();
    const n = WORD_NUMBERS[rawNum] ?? Number(rawNum);
    const unit = mAgo[2]!;
    if (Number.isFinite(n) && n > 0 && n <= 1000) {
      if (unit.startsWith("day")) return isoDate(new Date(base.getTime() - n * dayMs));
      if (unit.startsWith("week")) return isoDate(new Date(base.getTime() - n * 7 * dayMs));
      if (unit.startsWith("month")) return isoDate(addCalendarMonths(base, -n));
      if (unit.startsWith("year")) return isoDate(addCalendarYears(base, -n));
    }
  }

  const inRe = new RegExp(`^in\\s+(${countToken})\\s+(day|days|week|weeks|month|months|year|years)$`);
  const mIn = p.match(inRe);
  if (mIn) {
    const rawNum = mIn[1]!.replace(/^a\s+/, "").replace(/\s+of$/, "").trim();
    const n = WORD_NUMBERS[rawNum] ?? Number(rawNum);
    const unit = mIn[2]!;
    if (Number.isFinite(n) && n > 0 && n <= 1000) {
      if (unit.startsWith("day")) return isoDate(new Date(base.getTime() + n * dayMs));
      if (unit.startsWith("week")) return isoDate(new Date(base.getTime() + n * 7 * dayMs));
      if (unit.startsWith("month")) return isoDate(addCalendarMonths(base, n));
      if (unit.startsWith("year")) return isoDate(addCalendarYears(base, n));
    }
  }

  return null;
}

const DATE_RE = /\b(?:\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}|\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?|\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?:\s+\d{4})?)\b/gi;
const TIME_PHRASE_RE = /\b(?:last\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|next\s+(?:week|month|year)|yesterday|today|tomorrow|half\s+a\s+year\s+ago|(?:a\s+couple\s+of|couple\s+of|a\s+few|\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a|an|few|several)\s+(?:day|days|week|weeks|month|months|year|years)\s+ago|in\s+(?:a\s+couple\s+of|a\s+few|\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+(?:day|days|week|weeks|month|months|year|years)|this\s+(?:week|month|year))\b/gi;
const DURATION_RE = /\b\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes)(?:\s+(?:and\s+)?\d+\s+(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes))?\b/gi;
const ENTITY_RE = /\b[A-Z][a-zA-Z0-9']+(?:\s+[A-Z0-9][a-zA-Z0-9'.]*){0,3}\b/g;

export function extractEvidenceSignals(text: string, refIso?: string | null): EvidenceSignals {
  const dates = [...new Set((text.match(DATE_RE) ?? []).map((s) => s.trim()))].slice(0, 12);
  const numbers = [...new Set((text.match(/\b\d+(?:[.,]\d+)?\b/g) ?? []).filter((n) => n.length <= 8))].slice(0, 16);
  const entities = [...new Set(
    (text.match(ENTITY_RE) ?? [])
      .map((s) => s.trim().replace(/[.,;:!?]+$/, ""))
      .filter((s) => {
        if (s.length < 3) return false;
        const firstWord = s.split(/\s+/)[0] ?? "";
        if (ENTITY_STOP.test(s) || (s.split(/\s+/).length === 1 && ENTITY_STOP.test(firstWord))) return false;
        if (ENTITY_STOP.test(firstWord) && s.split(/\s+/).length === 2 && /^(?:is|are|was|were|have|had|has)$/i.test(s.split(/\s+/)[1] ?? "")) return false;
        return true;
      }),
  )].slice(0, 12);
  const timePhrases = [...new Set((text.match(TIME_PHRASE_RE) ?? []).map((s) => s.trim().toLowerCase().replace(/\s+/g, " ")))].slice(0, 12);
  const durations = [...new Set((text.match(DURATION_RE) ?? []).map((s) => s.trim().toLowerCase()))].slice(0, 12);

  const resolvedRefs: ResolvedDateRef[] = [];
  const normSet = new Set<string>();
  for (const tp of timePhrases) {
    const resolved = normalizeRelativeDate(tp, refIso);
    if (resolved) {
      resolvedRefs.push({ raw: tp, date: resolved });
      normSet.add(resolved);
    }
  }
  const normalizedDates = [...normSet].slice(0, 12);
  return { dates, numbers, entities, timePhrases, durations, normalizedDates, resolvedRefs };
}

/**
 * Extract single-valued attribute facts eligible for temporal invalidation
 * when a newer memory updates the same (subject, predicate).
 * Entity mentions are intentionally NOT returned here so mentioning an entity
 * twice never invalidates the earlier memory.
 */
export function extractAttributeFacts(text: string): ExtractedAttributeFact[] {
  const out: ExtractedAttributeFact[] = [];
  const seen = new Set<string>();
  const push = (subject: string, predicate: string, object: string, sentence: string, confidence = 0.75) => {
    const s = subject.trim().toLowerCase().replace(/\s+/g, " ");
    const p = predicate.trim().toLowerCase();
    const o = object.trim().replace(/[.,;:!?]+$/, "").trim();
    if (s.length < 2 || o.length < 1 || o.length > 80) return;
    const key = `${s}|${p}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind: "attribute", subject: s, predicate: p, object: o, valueText: sentence.trim().slice(0, 200), confidence });
  };

  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 5 && s.length <= 240);
  for (const sent of sentences) {
    // Pattern 1: "<Subject> is <Object>" for clear attribute phrases (e.g., "Project owner is Bob.")
    const isMatch = sent.match(/^(?:the\s+)?([A-Za-z][A-Za-z0-9' -]{2,40}?)\s+(?:is|are|was)\s+(?:now\s+)?([A-Za-z0-9][A-Za-z0-9' .\-+@#]{1,60})[.!]?$/);
    if (isMatch) {
      const subj = isMatch[1]!.trim();
      const obj = isMatch[2]!.trim();
      const subjLower = subj.toLowerCase();
      if (/^(?:i|it|this|that|there|here|what|who|when|where|which|he|she|they|we|you)$/.test(subjLower)) continue;
      if (/\b(?:owner|lead|manager|head|ceo|cto|status|version|plan|tier|timeout|limit|budget|price|deadline|address|timezone|email|phone|favorite|preferred|current|default|role|location|city|title|name|color|model|host|port|database|branch)\b/i.test(subj)) {
        push(subj, "is", obj, sent, 0.8);
        continue;
      }
    }

    // Pattern 2: "my <attr> is <val>"
    const myMatch = sent.match(/\bmy\s+(?:current\s+|new\s+)?([a-z][a-z0-9 ]{2,30}?)\s+is\s+(?:now\s+)?([^.,;!?]{1,60})/i);
    if (myMatch) {
      push(`user ${myMatch[1]!}`, "is", myMatch[2]!, sent, 0.78);
    }

    // Pattern 3: "I live in / moved to <Place>"
    const locMatch = sent.match(/\b[Ii]\s+(?:live in|moved to|relocated to|am based in|am living in)\s+([A-Z][a-zA-Z .'-]{2,40})/);
    if (locMatch) {
      push("user", "lives_in", locMatch[1]!, sent, 0.82);
    }

    // Pattern 4: "I work at / joined <Org>"
    const workMatch = sent.match(/\b[Ii]\s+(?:currently\s+)?(?:work at|work for|am working at|joined)\s+([A-Z][a-zA-Z0-9 .&'-]{2,40})/);
    if (workMatch) {
      push("user", "works_at", workMatch[1]!, sent, 0.75);
    }
  }
  return out.slice(0, 8);
}

function normalizeQueryTerms(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of raw) {
    if (QUERY_STOPWORDS.has(tok)) continue;
    if (tok.length < 2 && !/^\d$/.test(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/**
 * Simple suffix-tolerant term match used for aspect coverage and lexical checks.
 * Short tokens (<=4 chars) require word boundaries to avoid substring noise.
 */
export function termMatchesText(lowerText: string, term: string): boolean {
  if (!term) return false;
  if (term.length <= 4) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}s?\\b`).test(lowerText);
  }
  if (lowerText.includes(term)) return true;
  // Light plural/verb/noun stem tolerance for longer words (e.g. "tomatoes" <-> "tomato", "collection" <-> "collect")
  if (term.endsWith("es") && term.length >= 6 && lowerText.includes(term.slice(0, -2))) return true;
  if (term.endsWith("s") && term.length >= 5 && lowerText.includes(term.slice(0, -1))) return true;
  if (term.endsWith("ed") && term.length >= 6 && lowerText.includes(term.slice(0, -2))) return true;
  if (term.endsWith("ing") && term.length >= 7 && lowerText.includes(term.slice(0, -3))) return true;
  if (term.endsWith("ion") && term.length >= 8 && /(?:ct|pt|nt|st|rt)ion$/.test(term) && !/(?:question|section|mention|patient|fiction|portion)$/.test(term) && lowerText.includes(term.slice(0, -3))) return true;
  if (term.endsWith("ment") && term.length >= 9 && !/(?:ement|ament|iment)$/.test(term) && lowerText.includes(term.slice(0, -4))) return true;
  return false;
}

export function aspectMatchScore(lowerText: string, aspect: QueryAspect): number {
  if (aspect.terms.length === 0) return 0;
  let hits = 0;
  for (const t of aspect.terms) {
    if (termMatchesText(lowerText, t)) hits++;
  }
  return hits / aspect.terms.length;
}

export function isAspectCovered(lowerText: string, aspect: QueryAspect): boolean {
  if (aspect.terms.length === 0) return false;
  let hits = 0;
  for (const t of aspect.terms) {
    if (termMatchesText(lowerText, t)) hits++;
  }
  if (aspect.terms.length === 1) return hits === 1;
  if (aspect.terms.length === 2) return hits === 2;
  return hits >= Math.max(2, Math.ceil(aspect.terms.length * 0.5));
}

const FACT_VALUE_RE = /(?:\$\s?\d[\d,.]*|\b\d{1,2}:\d{2}\b|\b\d+(?:\.\d+)?\s*(?:days?|weeks?|months?|years?|hours?|minutes?|%|k|km|miles?|dollars?|lbs?|kg|oz|mg|ml)\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}|\b\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?|\b\d+(?:\.\d+)?\b)/i;
const BOILERPLATE_SENT_RE = /^(?:i(?:'m| am)\s+(?:happy|glad|sorry)\s+to\s+help|sure[!,.]|certainly[!,.]|of course[!,.]|here\s+(?:are|is)\s+(?:a\s+few|some)|let me know if|feel free to|hope this helps|good luck|great question|thank you|thanks[!,.])/i;
const SPEAKER_PREFIX_RE = /^[A-Z][a-zA-Z'_-]{0,20}:\s*/;
const CHAT_FILLER_RE = /^(?:(?:hey|hi|hello|yo|oh|wow|haha|hehe|yeah|yep|yup|nope|aww|aw|oh yeah|me too|will do|see ya|take care|sounds? (?:good|great|awesome|exciting|tough|amazing)|that'?s (?:so )?(?:great|awesome|cool|nice|amazing|sweet|exciting|tough)|glad you|you'?re doing|i'?m here for you|you think so|how (?:are|have) you|what'?s up|wassup|long time no see|congrats|have fun|you'?ve helped)\b)/i;

function isChatFiller(body: string): boolean {
  const b = body.trim();
  if (!b) return true;
  const hasValue = FACT_VALUE_RE.test(b);
  if (BOILERPLATE_SENT_RE.test(b) && !hasValue) return true;
  if (b.length < 14) {
    // Short sentences are filler ONLY when they look like chat filler and
    // carry no concrete value. Short factual statements ("I buy milk.")
    // must survive into the digest.
    return (CHAT_FILLER_RE.test(b) || BOILERPLATE_SENT_RE.test(b)) && !hasValue;
  }
  if (b.length <= 55 && CHAT_FILLER_RE.test(b) && !hasValue) return true;
  return false;
}

/**
 * Extract the 1-2 highest-signal sentences from a memory block that match the
 * query's core terms (and prefer sentences carrying concrete values such as
 * prices, times, dates, durations, or counts). Used to compile a compact
 * deterministic Key Facts digest at the top of packed context without dropping
 * the underlying raw evidence blocks.
 */
export function extractKeySentences(
  text: string,
  plan: QueryPlan,
  maxSentences = 2,
  allowSemanticFallback = false,
): string[] {
  const terms = [...new Set([...plan.coreTerms, ...plan.aspects.flatMap((a) => a.terms)])];
  if (terms.length === 0) return [];
  const rawSentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[-*•\d.]+\s*/, "").trim())
    .filter((s) => s.length >= 8 && s.length <= 280);
  if (rawSentences.length === 0) return [];

  const scored: { sent: string; score: number; idx: number; hasValue: boolean }[] = [];
  for (let i = 0; i < rawSentences.length; i++) {
    const sent = rawSentences[i] as string;
    const body = sent.replace(SPEAKER_PREFIX_RE, "").trim();
    if (BOILERPLATE_SENT_RE.test(body) || isChatFiller(body)) continue;
    // Skip generic assistant questions offering help ("Would you like me to...?")
    if (/\?$/.test(body) && /^(?:would you|do you want|shall i|can i|have you|did you|are you)\b/i.test(body)) continue;
    // Score against the message body (not the leading "Name:" prefix) so
    // speaker names don't inflate greetings into fake factual matches.
    const lower = body.toLowerCase();
    let termHits = 0;
    for (const t of terms) {
      if (termMatchesText(lower, t)) termHits++;
    }
    if (termHits === 0) continue;
    const hasValue = FACT_VALUE_RE.test(body);
    let aspectHits = 0;
    for (const a of plan.aspects) {
      if (aspectMatchScore(lower, a) >= 0.5) aspectHits++;
    }
    // Prefer declarative factual statements over long advice headers ending in ":"
    const colonPenalty = body.endsWith(":") ? 1.5 : 0;
    const lenPenalty = body.length > 200 ? 0.5 : 0;
    const firstPersonBonus = /\b(?:i|i'm|i've|i'd|my|we|she|he|they)\b/i.test(body) ? 0.8 : 0;
    const valueBonus = hasValue ? 1.6 : 0;
    const relTimeBonus = /\b(?:yesterday|today|tomorrow|last\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|\d+\s+(?:days?|weeks?|months?|years?)\s+ago)\b/i.test(body) ? 1.0 : 0;
    const score = termHits * 1.5 + aspectHits * 1.2 + valueBonus + firstPersonBonus + relTimeBonus - colonPenalty - lenPenalty;
    if (score >= 1.5) {
      scored.push({ sent, score, idx: i, hasValue });
    }
  }
  if (scored.length === 0 && allowSemanticFallback) {
    // Concise high-similarity user memory matched via dense vectors (synonyms
    // like "Sony"<->"photography", "cherry tomatoes"<->"homegrown", "power bank"<->"battery").
    const prefScored: { sent: string; score: number; idx: number }[] = [];
    for (let i = 0; i < rawSentences.length; i++) {
      const sent = rawSentences[i] as string;
      const body = sent.replace(SPEAKER_PREFIX_RE, "").trim();
      if (BOILERPLATE_SENT_RE.test(body) || isChatFiller(body)) continue;
      if (/\?$/.test(body) && /^(?:can you|could you|do you|what(?:'s| is| are)|any (?:tips|ideas|suggestions))\b/i.test(body)) continue;
      const prefCue = /\b(?:prefer|like|love|enjoy|favorite|hate|avoid|don't like|always|usually|currently|recently|using|buy|bought|paid|pay|got|installed|visited|harvested|working on|trying|experimenting|planning|collect|collection|dr\.|mr\.|ms\.)\b/i.test(body) ? 1.5 : 0;
      const fp = /\b(?:i|i'm|i've|my|we)\b/i.test(body) ? 1 : 0;
      const val = FACT_VALUE_RE.test(body) ? 0.8 : 0;
      if (prefCue + fp + val >= 1.5) {
        prefScored.push({ sent, score: prefCue + fp + val, idx: i });
      }
    }
    if (prefScored.length > 0) {
      prefScored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      return prefScored.slice(0, 1).map((p) => p.sent);
    }
    // Fallback: first usable declarative sentence (not filler / boilerplate /
    // assistant-help question), so a preference question still gets a digest
    // line when no explicit preference cue matched. [] only if none exists.
    for (const sent of rawSentences) {
      const body = sent.replace(SPEAKER_PREFIX_RE, "").trim();
      if (!body || BOILERPLATE_SENT_RE.test(body) || isChatFiller(body)) continue;
      if (/\?$/.test(body) && /^(?:can you|could you|do you|what(?:'s| is| are)|any (?:tips|ideas|suggestions)|would you|do you want|shall i|can i|have you|did you|are you)\b/i.test(body)) continue;
      if (/^(?:would you|do you want|shall i|can i|have you|did you|are you)\b/i.test(body)) continue;
      return [sent];
    }
    return [];
  }
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked = scored.slice(0, maxSentences).sort((a, b) => a.idx - b.idx);
  return picked.map((p) => p.sent);
}

function stripAspectLead(raw: string): string {
  return raw
    .replace(/^(?:which|what|when|where|who|how\s+many|how\s+long|how\s+much)\b[^,'"]*?(?:first|last|earlier|later|before|after|between|happened|did i|have i|was|were)\b[,:\s]*/i, "")
    .replace(/^(?:the|a|an|my|of|did|i|was|were|have|had)\s+/gi, "")
    .replace(/[?.!,;:]+$/, "")
    .trim();
}

/**
 * Parse a user query into retrieval intent, stopword-free terms, and
 * distinct comparison/multi-hop aspects (sides) for guaranteed coverage.
 */
export function planQuery(query: string): QueryPlan {
  const q = (query || "").trim();
  const ql = q.toLowerCase();
  const numbers = [...new Set(q.match(/\d+/g) ?? [])];
  const coreTerms = normalizeQueryTerms(q);

  const isDiff = /\b(?:how many (?:days|weeks|months|years|hours|minutes)|how long (?:ago|did|between|before|after|have i)|had passed between|passed between|days? before|days? after)\b/.test(ql);
  const isOrder = /\b(?:which\b.+\b(?:first|last|earlier|later)|came first|happened first|did .+ first|started first|finished first|completed first|purchased first|got first|set up first|read first)\b/.test(ql);
  const isWhen = /\b(?:when|what date|what time|how many months ago|how many days ago|how many weeks ago|how many years ago|how long ago)\b/.test(ql);
  const isCount = /\b(?:how many|how much|total|number of|count)\b/.test(ql) && !isDiff && !isWhen;
  const isComparison = isOrder || isDiff || /\b(?:vs\.?|versus|compared to|between .+ and|\bor\b)\b/.test(ql);
  const isStateUpdate = /\b(?:current|currently|latest|most recent|recent|now|update|updated|moved|move|personal best|best time|pre-approved|new address|new job|still)\b/.test(ql)
    || /\bwhat (?:is|was) my\b/.test(ql);

  let intent: QueryIntent = "factual";
  if (isDiff) intent = "temporal_diff";
  else if (isOrder) intent = "temporal_order";
  else if (isWhen) intent = "temporal_when";
  else if (isCount) intent = "count";
  else if (isComparison) intent = "comparison";

  const wantsTime = isDiff || isOrder || isWhen || isStateUpdate || /\b(?:before|after|first|last|ago|date|january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(ql);
  const wantsCount = isCount || /\bhow many\b/.test(ql);
  const wantsComparison = isComparison;
  const needsChronology = isOrder || isDiff || isWhen || isStateUpdate;

  const aspects: QueryAspect[] = [];
  const seenKey = new Set<string>();
  const addAspect = (raw: string) => {
    const cleaned = stripAspectLead(raw).trim();
    const terms = normalizeQueryTerms(cleaned).slice(0, 5);
    if (terms.length === 0) return;
    const key = [...terms].sort().join("|");
    if (seenKey.has(key)) return;
    // Skip duplicate subset of an existing multi-term aspect
    for (const existing of aspects) {
      if (terms.every((t) => existing.terms.includes(t)) && terms.length <= existing.terms.length) return;
    }
    seenKey.add(key);
    aspects.push({ label: terms.slice(0, 3).join(" "), raw: cleaned, terms });
  };

  // 1. Explicit quoted spans are always highest-signal aspects.
  for (const m of q.matchAll(/'([^']{2,60})'|"([^"]{2,60})"/g)) {
    const span = (m[1] || m[2] || "").trim();
    if (span) addAspect(span);
  }

  // 2. Explicit comparison split ("X or Y", "between X and Y", "before X did I ... Y").
  if (isComparison || /\b(?:before|after)\b/.test(ql)) {
    // Strip leading question clause up to comma if present: "Which device did I set up first, X or Y?"
    const commaIdx = q.indexOf(",");
    const body = commaIdx >= 0 && q.slice(0, commaIdx).length <= 65 && /\b(?:which|what|who)\b/i.test(q.slice(0, commaIdx))
      ? q.slice(commaIdx + 1)
      : q;

    const splitParts = body
      .replace(/\?+$/, "")
      .split(/\b(?:or|vs\.?|versus|compared to|before|after)\b/i)
      .map((s) => s.trim())
      .filter((s) => s.length >= 3);
    if (splitParts.length >= 2) {
      for (const part of splitParts) {
        // Handle "between X and Y"
        if (/\bbetween\b/i.test(part) && /\band\b/i.test(part)) {
          const afterBetween = part.replace(/^.*?\bbetween\b\s+/i, "");
          for (const sub of afterBetween.split(/\band\b/i)) addAspect(sub);
        } else {
          // If this part already contains a quoted span we added, skip duplicating it
          const partLower = part.toLowerCase();
          const alreadyQuoted = aspects.some((a) => partLower.includes(a.raw.toLowerCase()));
          if (!alreadyQuoted) addAspect(part);
        }
      }
    } else if (/\bbetween\b/i.test(body) && /\band\b/i.test(body)) {
      const m = body.match(/\bbetween\s+(.+?)\s+and\s+([^?.!]+)/i);
      if (m) {
        addAspect(m[1]!);
        addAspect(m[2]!);
      }
    }
  }

  // 3. Capitalized multi-word names / products not already captured.
  if (aspects.length < 4) {
    for (const m of q.matchAll(/\b([A-Z][a-zA-Z0-9]+(?:\s+[A-Z0-9][a-zA-Z0-9.]+){1,4})\b/g)) {
      const phrase = m[1]!.trim();
      if (/^(?:Which|What|When|Where|Who|How)\b/.test(phrase)) continue;
      addAspect(phrase);
    }
  }

  const finalAspects = aspects.slice(0, 4);
  return {
    intent,
    coreTerms,
    numbers,
    aspects: finalAspects,
    wantsTime,
    wantsCount,
    wantsComparison,
    needsChronology,
    needsCoverage: finalAspects.length >= 2,
  };
}
