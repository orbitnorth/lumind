// Shared Lumind types. Mirrors SDK-PLAN.md section 3, trimmed to the MVP surface.

export type MemoryKind = "episodic" | "semantic" | "procedural" | "working";

export type Scope = {
  userId?: string;
  agentId?: string;
  sessionId?: string;
  orgId?: string;
  namespace?: string;
};

export type MemorySource = {
  kind: "chat" | "document" | "tool" | "import";
  uri?: string;
  trust?: "trusted" | "untrusted";
};

export type MemoryStatus = "active" | "superseded" | "forgotten" | "quarantined";

export type MemoryScores = {
  duplicate: number;
  contradiction: number;
  staleness: number;
  pii: number;
  missingSource: number;
  quality: number;
};

export type Memory = {
  id: string;
  scope: Scope;
  kind: MemoryKind;
  content: string;
  contentHash: string;
  source: MemorySource | null;
  validAt: string;
  invalidAt: string | null;
  createdAt: string;
  expiredAt: string | null;
  status: MemoryStatus;
  sensitivity: "normal" | "pii";
  importance: number;
  metadata: Record<string, unknown>;
  version: number;
  lastUsedAt: string | null;
  useCount: number;
  legalHold: boolean;
  scores: MemoryScores;
  derivedFrom?: string | null;
};

export type RememberInput = {
  content: string;
  kind?: MemoryKind;
  scope?: Scope;
  source?: MemorySource;
  validAt?: string;
  invalidAt?: string;
  importance?: number;
  metadata?: Record<string, unknown>;
  legalHold?: boolean;
};

export type DedupeMethod = "exact" | "minhash" | "embedding" | "cascade" | "off";

export type RememberOptions = {
  dedupe?: DedupeMethod;
  contradiction?: "flag" | "off" | "judge";
  /** When a memoryDistiller is configured, set false to skip distillation for this write. */
  distill?: boolean;
};

export type ContradictionCandidate = {
  memoryId: string;
  newerId: string;
  kind: "contradiction" | "update";
  confidence: number;
  reason: string;
  /** "rules" for the heuristic detector, "judge" when an injected judge confirmed it. */
  source?: "rules" | "judge";
};

// An injected judge decides whether a rules-flagged pair really conflicts.
// Lumind ships no model call of its own: the caller wraps whatever model it
// already uses. The judge is review-only - it can clear or confirm a rules
// candidate, but it never merges, forgets or invalidates a memory.
export type ContradictionJudgeInput = {
  newerContent: string;
  existingContent: string;
  existingMemoryId: string;
  ruleKind: "contradiction" | "update";
  ruleConfidence: number;
  ruleReason: string;
};

export type ContradictionJudgeVerdict = {
  contradicts: boolean;
  kind?: "contradiction" | "update";
  confidence?: number;
  reason?: string;
};

export type ContradictionJudge = (
  input: ContradictionJudgeInput,
) => Promise<ContradictionJudgeVerdict> | ContradictionJudgeVerdict;

export type ContradictionJudgeLimits = {
  /** Max judge calls for one remember() write. Default 1. */
  maxPerWrite?: number;
  /** Max judge calls per calendar day (by the client clock). Default 100. */
  maxPerDay?: number;
};

export type ReviewKind = "duplicate" | "contradiction" | "stale" | "pii";
export type ReviewStatus = "open" | "resolved";
export type ReviewAction = "keep" | "forget" | "supersede" | "redact";

export type ReviewItem = {
  id: string;
  memoryId: string;
  relatedId: string | null;
  kind: ReviewKind;
  status: ReviewStatus;
  reason: string;
  proposedAction: ReviewAction;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
};

export type RememberResult = {
  memory: Memory;
  duplicateOf: string | null;
  contradictions: ContradictionCandidate[];
  reviewItems: ReviewItem[];
  /** True when same-scope peers exceeded the configured comparison cap (CORE-2). */
  peerCapHit?: boolean;
  /** How many peers dedupe/contradiction actually compared against. */
  peersCompared?: number;
  /** Distilled child facts stored for this memory (opt-in distillation only). */
  distilled?: Memory[];
};

export type RecallHit = {
  memory: Memory;
  score: number;
  paths: { bm25: number; vector: number };
  reason: string;
};

export type RecallRequest = {
  query: string;
  scope?: Scope;
  k?: number;
  kinds?: MemoryKind[];
  includeNonActive?: boolean;
};

export type SectionFilter = {
  kind?: MemoryKind;
  pinned?: boolean;
};

export type SectionQuota = {
  name: string;
  share: number;
  filter?: SectionFilter;
};

import type { AnswerStyle, ComposedEvidence, ResolvedAnswerStyle } from "./compose.ts";

export type Placement = "relevance" | "start" | "end" | "sandwich";

export type CostModel = {
  inputPerMTok: number;
  cachedInputPerMTok: number;
  outputPerMTok: number;
  cacheHitRate: number;
};

export type PackRequest = {
  query: string;
  budgetTokens: number;
  scope?: Scope;
  sections?: SectionQuota[];
  placement?: Placement;
  suppressContradictions?: boolean;
  hybrid?: "auto" | "always" | "never";
  k?: number;
  cost?: Partial<CostModel>;
  outputTokens?: number;
  /** Downstream answer style hint ("auto" detects factual/preference/counting/temporal). */
  answerStyle?: AnswerStyle;
  /** Enable query decomposition ("auto" uses deterministic; "off" disables). Default "auto". */
  decompose?: "auto" | "off";
  /** Override reranking for this pack() call (requires configured reranker). */
  rerank?: boolean;
  /** Drop a raw parent turn once its distilled child fact(s) are packed. Default false (keep both). */
  collapseDistilledParents?: boolean;
};

export type PackedItem = {
  memoryId: string;
  section: string;
  rank: number;
  score: number;
  tokens: number;
  position: number;
  reason: string;
  preview: string;
};

export type ExcludedReason = "budget" | "duplicate" | "contradiction" | "policy" | "low_score";

export type ExcludedItem = {
  memoryId: string;
  reason: ExcludedReason;
  detail: string;
};

export type Manifest = {
  manifestVersion: 1;
  requestId: string;
  query: string;
  budget: number;
  used: number;
  /** Which counter produced every token number in this manifest. */
  tokenizer: { id: string; exact: boolean };
  /** Which embedder produced the retrieval vectors, including fallbacks. */
  embedding: { modelId: string; dimensions: number; provider: string; fallback: boolean };
  sections: { name: string; budget: number; used: number }[];
  retrieval: {
    method: "bm25" | "vector" | "rrf";
    pathScores: { bm25: number; vector: number };
    hybridRequested: "auto" | "always" | "never";
    candidatesScanned?: number;
    candidatesTotal?: number;
    scanCapped?: boolean;
    adapterCandidates?: number;
    /** Sub-queries generated for multi-query RRF fusion (Phase 1). */
    subQueries?: string[];
    /** True when an injected queryDecomposer callback ran (Phase 1). */
    decomposerUsed?: boolean;
    /** Active reranker model id when reranking ran (Phase 2). */
    reranker?: { modelId: string; candidatesReranked: number; fallback?: boolean };
    /** Count of distilled child memories included in packed context (Phase 3). */
    distilledIncluded?: number;
  };
  items: PackedItem[];
  excluded: ExcludedItem[];
  cache: { prefixHitTokens: number; cacheHitRate: number; estimatedSavingsUsd: number };
  cost: {
    inputUsd: number;
    cachedInputUsd: number;
    outputUsd: number;
    totalUsd: number;
    prices: { inputPerMTok: number; cachedInputPerMTok: number; outputPerMTok: number };
    note: string;
  };
  adapter: { enabled: boolean; hits: number };
  /** Resolved answer style for consumers (optional, backward-compatible). */
  answerStyle?: ResolvedAnswerStyle;
  /** Recommended system prompt instruction matching answerStyle (optional). */
  answerStylePrompt?: string;
  /** Deterministic computed signals (currency sum, duration sum, or date diff) when detected. */
  composed?: ComposedEvidence;
};

export type PackedContext = {
  context: string;
  tokens: number;
  costUsd: number;
  items: PackedItem[];
  manifest: Manifest;
};

export type Policy = {
  ttlDays?: number;
  byKindTtlDays?: Partial<Record<MemoryKind, number>>;
  requireScope?: boolean;
  redaction: { pii: "mask" | "flag" | "off" };
  legalHold?: boolean;
  maxMemoryTokens?: number;
};

export type PolicyDecision = {
  policy: string;
  decision: "allow" | "mask" | "flag" | "deny";
  reason: string;
};

export type SimulationReport = {
  policy: "utility" | "fifo";
  capacity: number;
  candidates: number;
  wouldKeep: { id: string; utility: number; content: string }[];
  wouldForget: {
    id: string;
    content: string;
    utility: number;
    lastUsedAt: string | null;
    reason: string;
  }[];
  tokensFreed: number;
};

export type MemoryVersion = {
  version: number;
  content: string;
  contentHash: string;
  changedBy: string;
  reason: string;
  createdAt: string;
};

export type InspectReport = {
  memory: Memory;
  versions: MemoryVersion[];
  edges: { relation: string; memoryId: string; reason: string | null; createdAt: string }[];
  retrievals: {
    eventId: string;
    at: string;
    queryHash: string;
    included: boolean;
    rank: number | null;
    score: number | null;
    section: string | null;
    reason: string | null;
  }[];
  retrievalCount: number;
  reviews: ReviewItem[];
  ledger: { id: number; event: string; actor: string; at: string; payload: unknown }[];
};

// Read-only view of one append-only ledger row.
export type LedgerEventView = {
  id: number;
  entity: string;
  entityId: string;
  event: string;
  payload: unknown;
  actor: string;
  at: string;
};

export type ForgetOptions = {
  reason: string;
  mode?: "soft" | "hard";
};

export type RetentionOptions = {
  capacity: number;
  policy?: "utility" | "fifo";
  halfLifeDays?: number;
  /** Restrict candidates to one scope (default: all scopes). */
  scope?: Scope;
};

export type EnforceRetentionOptions = RetentionOptions & {
  /** Default true: report only, write nothing. */
  dryRun?: boolean;
  /** How candidates are forgotten. Default "soft". */
  mode?: "soft" | "hard";
  /** Recorded in every forget ledger event. */
  reason?: string;
};

export type EnforceRetentionReport = {
  dryRun: boolean;
  mode: "soft" | "hard";
  capacity: number;
  policy: "utility" | "fifo";
  candidates: number;
  wouldForget: SimulationReport["wouldForget"];
  /** Ids actually forgotten (empty on dry runs). */
  forgotten: string[];
  /** Candidates under legal hold; a real run refuses (policy_denied) instead of skipping silently. */
  skippedLegalHold: string[];
  tokensFreed: number;
};

export type HealthReport = {
  total: number;
  byStatus: Record<string, number>;
  duplicates: number;
  contradictions: number;
  pii: number;
  score: number;
  /** Active embedder used for retrieval/packing; fallback is true when the hash stand-in is active. */
  embedding: { modelId: string; dimensions: number; provider: string; fallback: boolean };
  /** Human-readable warnings (for example: hash embedding fallback is active). */
  warnings: string[];
};
