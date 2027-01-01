// @lumind/sdk - the local embedded client.
//
// createLumind({ dbPath }) opens (or creates) an SQLite ledger and exposes the
// MVP surface: remember, recall, pack, inspect, forget, plus review and
// retention simulation. An optional adapter mirrors writes/deletes to an
// external store; the ledger remains the source of truth.
//
// Everything local: no network by default. Embeddings come from a local ONNX
// MiniLM model when its files are cached, with the labelled hashed n-gram
// fallback otherwise (see packages/core/src/embeddings.ts).

import { mkdirSync } from "node:fs";
import type { LedgerDb } from "../../core/src/index.ts";
import { PgLedgerDb } from "../../core/src/pg-ledger.ts";
import { RemoteLumindClient } from "./remote.ts";
import { dirname } from "node:path";
import {
  DEFAULT_COST_MODEL,
  LumindError,
  appendLedgerAsync,
  bm25Scores,
  checkContradiction,
  checkDuplicateCascade,
  contentHash,
  cosine,
  countByAsync,
  defaultSections,
  embed,
  evaluateWritePolicy,
  extractAttributeFacts,
  extractEvidenceSignals,
  fromJson,
  memoryPolicy,
  packContext,
  planQuery,
  decomposeQuery,
  sanitizeSubQueries,
  resolveReranker,
  blendRerankScores,
  collectResolvedDateAnchors,
  parseDistilledFacts,
  parseReferenceDate,
  qualityScore,
  redactPii,
  requestId,
  resolveCostModel,
  resolveEmbeddingProvider,
  resolveTokenizer,
  rrfFuse,
  round,
  scanPii,
  scopeKey,
  scopeMatches,
  simulateRetention,
  stalenessScore,
  openLedger,
  memoryId,
  reviewId,
  toVector,
  SqliteLedgerDb,
} from "../../core/src/index.ts";
import type { QueryDecomposer, QueryDecomposerLimits, Reranker, RerankerChoice, MemoryDistiller, DistillLimits, SessionObserver } from "../../core/src/index.ts";
import type {
  Adapter,
  AdapterHit,
} from "../../adapters/src/index.ts";
import type {
  ContradictionCandidate,
  ContradictionJudge,
  ContradictionJudgeLimits,
  EnforceRetentionOptions,
  EnforceRetentionReport,
  Manifest,
  CostModel,
  EmbeddingChoice,
  EmbeddingProvider,
  ForgetOptions,
  HealthReport,
  InspectReport,
  LedgerEventView,
  Memory,
  MemoryKind,
  MemoryScores,
  MemoryVersion,
  PiiMatch,
  MemorySource,
  MemoryStatus,
  PackRequest,
  PackedContext,
  Policy,
  PolicyDecision,
  RecallHit,
  RecallRequest,
  RememberInput,
  RememberOptions,
  RememberResult,
  RetentionOptions,
  ReviewAction,
  ReviewItem,
  ReviewKind,
  ReviewStatus,
  Scope,
  SimulationReport,
  Tokenizer,
  TokenizerChoice,
} from "../../core/src/index.ts";

/**
 * Options for createLumind:
 * - dbPath: SQLite file path, or ":memory:" for an ephemeral ledger.
 * - adapter: optional external projection mirrored on writes/deletes.
 * - clock: injectable ISO time source (tests use a fixed clock).
 * - policy: TTL, scope, redaction and legal-hold defaults.
 * - cost: prices used by the manifest cost estimate.
 * - embedding: embedder choice; default "auto" (local ONNX when cached, else hash).
 * - tokenizer: token counter; default real BPE (gpt-tokenizer).
 * - modelCacheDir: where local ONNX model files live.
 * - contradictionJudge: optional injected judge consulted only on pairs the
 *   rules already flagged. Lumind ships no model call; supply a function that
 *   wraps your own model. Review-only: it can clear or confirm a candidate,
 *   never invalidate a memory. See "judge" under RememberOptions.
 * - judgeLimits: per-write / per-day caps on judge calls.
 */
type LumindCommonOptions = {
  adapter?: Adapter;
  clock?: () => string;
  policy?: Partial<Policy>;
  cost?: Partial<CostModel>;
  embedding?: EmbeddingChoice;
  tokenizer?: TokenizerChoice;
  modelCacheDir?: string;
  contradictionJudge?: ContradictionJudge;
  judgeLimits?: ContradictionJudgeLimits;
  /** Optional injected query decomposer (Phase 1). Off by default; deterministic fallback used. */
  queryDecomposer?: QueryDecomposer;
  queryDecomposerLimits?: QueryDecomposerLimits;
  /** Override local embedding model id (e.g. Xenova/bge-base-en-v1.5). */
  embeddingModel?: string;
  /** Optional second-stage reranker (Phase 2). Off by default. */
  reranker?: RerankerChoice;
  rerankerOptions?: { topK?: number; alpha?: number; modelId?: string; cacheDir?: string };
  /** Optional injected LLM distiller (Phase 3). Off by default. */
  memoryDistiller?: MemoryDistiller;
  distillLimits?: DistillLimits;
  /** Optional injected session observer (LLM summary per session). Off by default; see observeSession(). */
  sessionObserver?: SessionObserver;
  /**
   * Local bounds. `peerCandidates` caps how many same-scope active memories
   * the write path compares for dedupe/contradiction (default 200); reaching
   * the cap is reported on the result (`peerCapHit`) and in the ledger.
   * `maxActiveScan` caps how many active memories the read path (pack/recall)
   * scores in JS per request (default 5000); truncation is reported in manifest.
   */
  limits?: { peerCandidates?: number; maxActiveScan?: number };
};

export type SqliteLumindOptions = LumindCommonOptions & {
  dbPath: string;
};

export type PostgresLumindOptions = LumindCommonOptions & {
  postgres: string | { connectionString: string; pool?: unknown };
  /** Tenant scope for hosted-style multi-tenant PG. Defaults to "local". */
  tenantId?: string;
  /** Project scope. Defaults to "default". */
  projectId?: string;
};

export type HostedLumindOptions = {
  url: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  headers?: Record<string, string>;
};

export type CreateLumindOptions = SqliteLumindOptions | PostgresLumindOptions | HostedLumindOptions;

export type ExportOptions = {
  /** Only "jsonl" is supported: one JSON ledger event per yielded string. */
  format?: "jsonl";
};

export type ProjectionDrift = {
  id: string;
  reason: "missing_in_adapter" | "forgotten_in_adapter" | "missing_in_ledger" | "status_mismatch" | "content_mismatch";
  expectedStatus?: string;
  actualStatus?: string;
};

export type VerifyProjectionReport = {
  ok: boolean;
  scope: Scope | null;
  sourceMemories: number;
  adapterMemories: number;
  missingInAdapter: string[];
  forgottenInAdapter: string[];
  missingInLedger: string[];
  mismatched: ProjectionDrift[];
};

export type ReindexReport = {
  dryRun: boolean;
  scope: Scope | null;
  scanned: number;
  written: number;
  deleted: number;
  skipped: number;
  errors: { id: string; op: "write" | "delete"; message: string }[];
};

export type EmbeddingInfo = { modelId: string; dimensions: number; provider: string; fallback: boolean };

export type EmbeddingStatus = EmbeddingInfo & {
  /** Embeddings stored for the current model id. */
  current: number;
  /** Embeddings stored for other (older) model ids. */
  stale: number;
  /** Non-forgotten memories without a current-model embedding. */
  missing: number;
  models: { modelId: string; count: number }[];
};

export type ReembedReport = EmbeddingInfo & {
  total: number;
  embedded: number;
  skipped: number;
  fromModels: string[];
};

type MemoryRow = {
  id: string;
  scope_key: string;
  scope_json: string;
  kind: string;
  content: string;
  content_hash: string;
  source_json: string | null;
  valid_at: string;
  invalid_at: string | null;
  created_at: string;
  expired_at: string | null;
  status: string;
  sensitivity: string;
  importance: number;
  metadata_json: string;
  scores_json: string;
  version: number;
  last_used_at: string | null;
  use_count: number;
  legal_hold: number;
};

type ReviewRow = {
  id: number;
  memory_id: string;
  related_id: string | null;
  kind: string;
  status: string;
  reason: string;
  proposed_action: string;
  created_at: string;
  resolved_at: string | null;
  resolution: string | null;
};

type RankedItem = {
  memory: Memory;
  score: number;
  bm25: number;
  vector: number;
  bm25Rank: number;
  vectorRank: number;
};

type RankingResult = {
  ordered: RankedItem[];
  method: "bm25" | "vector" | "rrf";
  pathScores: { bm25: number; vector: number };
};

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function emptyScores(): MemoryScores {
  return { duplicate: 0, contradiction: 0, staleness: 0, pii: 0, missingSource: 0, quality: 1 };
}

// Conditional hybrid retrieval (FINDINGS E2: RRF only helps when both paths
// are strong; a weak dense path drags fusion below BM25 alone). "auto" uses RRF
// only when BM25 has a match and the dense top score clears a floor.
// With an embedding provider, query/memory vectors are passed in; without one
// the legacy hashed n-gram stand-in keeps the function usable on its own.
function rankMemories(
  query: string,
  memories: Memory[],
  hybrid: "auto" | "always" | "never",
  vectors?: { query: Float64Array; byMemory: Map<string, Float64Array> },
): RankingResult {
  if (memories.length === 0) {
    return { ordered: [], method: "bm25", pathScores: { bm25: 0, vector: 0 } };
  }
  const docs = memories.map((m) => m.content);
  const bm = bm25Scores(query, docs);
  const qv = vectors?.query ?? embed(query);
  const vec = memories.map((m) => cosine(qv, vectors?.byMemory.get(m.id) ?? embed(m.content)));
  const indices = memories.map((_, i) => i);
  const bm25Order = [...indices].sort((a, b) => (bm[b] as number) - (bm[a] as number) || a - b);
  const vectorOrder = [...indices].sort((a, b) => (vec[b] as number) - (vec[a] as number) || a - b);
  const bm25Top = Math.max(0, ...bm);
  const vectorTop = Math.max(0, ...vec);

  let method: "bm25" | "vector" | "rrf";
  if (hybrid === "never") method = "bm25";
  else if (hybrid === "always") method = "rrf";
  else method = bm25Top > 0 && vectorTop >= 0.2 ? "rrf" : bm25Top > 0 ? "bm25" : "vector";

  const bm25Rank = new Map(bm25Order.map((idx, r) => [idx, r + 1]));
  const vectorRank = new Map(vectorOrder.map((idx, r) => [idx, r + 1]));

  let order: number[];
  let scoreOf: (idx: number) => number;
  if (method === "bm25") {
    const max = bm25Top || 1;
    order = bm25Order;
    scoreOf = (i) => clamp01((bm[i] as number) / max);
  } else if (method === "vector") {
    order = vectorOrder;
    scoreOf = (i) => clamp01(vec[i] as number);
  } else {
    const fused = rrfFuse([
      bm25Order.map((i) => String(i)),
      vectorOrder.map((i) => String(i)),
    ]);
    const max = Math.max(0, ...fused.values()) || 1;
    order = [...indices].sort((a, b) => {
      const fa = fused.get(String(a)) ?? 0;
      const fb = fused.get(String(b)) ?? 0;
      return fb - fa || (bm[b] as number) - (bm[a] as number) || a - b;
    });
    scoreOf = (i) => clamp01((fused.get(String(i)) ?? 0) / max);
  }

  return {
    method,
    pathScores: { bm25: bm25Top, vector: vectorTop },
    ordered: order.map((idx) => ({
      memory: memories[idx] as Memory,
      score: scoreOf(idx),
      bm25: bm[idx] as number,
      vector: vec[idx] as number,
      bm25Rank: bm25Rank.get(idx) ?? 0,
      vectorRank: vectorRank.get(idx) ?? 0,
    })),
  };
}

async function inTransaction<T>(db: LedgerDb, fn: () => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

export class LumindClient {
  private db: LedgerDb;
  private adapter: Adapter | undefined;
  private clock: () => string;
  private policy: Policy;
  private cost: CostModel;
  private embedding: EmbeddingProvider;
  private tokenizer: Tokenizer;
  private contradictionJudge: ContradictionJudge | undefined;
  private judgeLimits: Required<ContradictionJudgeLimits>;
  private peerCap: number;
  private maxActiveScan: number;
  private packCounter = 0;
  private queryDecomposer: QueryDecomposer | undefined;
  private maxSubQueries: number;
  private reranker: Reranker | null;
  private rerankTopK: number;
  private rerankAlpha: number;
  private memoryDistiller: MemoryDistiller | undefined;
  private distillLimits: Required<DistillLimits>;
  private sessionObserver: SessionObserver | undefined;

  constructor(options: SqliteLumindOptions & { _db?: LedgerDb }) {
    const dbPath = options.dbPath;
    if (options._db) {
      this.db = options._db;
    } else {
      if (typeof dbPath !== "string" || dbPath.length === 0) {
        throw new LumindError("invalid_request", "createLumind: dbPath is required");
      }
      if (dbPath !== ":memory:") {
        mkdirSync(dirname(dbPath), { recursive: true });
      }
      this.db = new SqliteLedgerDb(openLedger(dbPath));
    }
    this.adapter = options.adapter;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.policy = memoryPolicy(options.policy);
    this.cost = { ...DEFAULT_COST_MODEL, ...(options.cost ?? {}) };

    const envEmbedding = process.env.LUMIND_EMBEDDING as EmbeddingChoice | undefined;
    this.embedding = resolveEmbeddingProvider(options.embedding ?? envEmbedding ?? "auto", {
      cacheDir: options.modelCacheDir,
      modelId: options.embeddingModel ?? process.env.LUMIND_EMBEDDING_MODEL,
    });
    const envTokenizer = process.env.LUMIND_TOKENIZER as TokenizerChoice | undefined;
    this.tokenizer = resolveTokenizer(options.tokenizer ?? envTokenizer ?? undefined);

    if (options.contradictionJudge !== undefined && typeof options.contradictionJudge !== "function") {
      throw new LumindError("invalid_request", "createLumind: contradictionJudge must be a function");
    }
    this.contradictionJudge = options.contradictionJudge;
    const limits = options.judgeLimits ?? {};
    for (const key of ["maxPerWrite", "maxPerDay"] as const) {
      const value = limits[key];
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new LumindError("invalid_request", `createLumind: judgeLimits.${key} must be a non-negative integer`);
      }
    }
    this.judgeLimits = {
      maxPerWrite: limits.maxPerWrite ?? 1,
      maxPerDay: limits.maxPerDay ?? 100,
    };
    if (options.queryDecomposer !== undefined && typeof options.queryDecomposer !== "function") {
      throw new LumindError("invalid_request", "createLumind: queryDecomposer must be a function");
    }
    this.queryDecomposer = options.queryDecomposer;
    const maxSubQueries = options.queryDecomposerLimits?.maxSubQueries ?? 3;
    if (!Number.isInteger(maxSubQueries) || maxSubQueries < 0 || maxSubQueries > 6) {
      throw new LumindError("invalid_request", "createLumind: queryDecomposerLimits.maxSubQueries must be an integer between 0 and 6");
    }
    this.maxSubQueries = maxSubQueries;
    this.reranker = resolveReranker(
      options.reranker ?? ((process.env.LUMIND_RERANKER as RerankerChoice | undefined) ?? "off"),
      { modelId: options.rerankerOptions?.modelId, cacheDir: options.rerankerOptions?.cacheDir ?? options.modelCacheDir },
    );
    this.rerankTopK = Math.max(1, Math.min(200, options.rerankerOptions?.topK ?? 40));
    this.rerankAlpha = Math.max(0, Math.min(1, options.rerankerOptions?.alpha ?? 0.6));
    if (options.memoryDistiller !== undefined && typeof options.memoryDistiller !== "function") {
      throw new LumindError("invalid_request", "createLumind: memoryDistiller must be a function");
    }
    this.memoryDistiller = options.memoryDistiller;
    if (options.sessionObserver !== undefined && typeof options.sessionObserver !== "function") {
      throw new LumindError("invalid_request", "createLumind: sessionObserver must be a function");
    }
    this.sessionObserver = options.sessionObserver;
    const dl = options.distillLimits ?? {};
    this.distillLimits = {
      maxPerWrite: dl.maxPerWrite ?? 1,
      maxPerDay: dl.maxPerDay ?? 500,
      maxFactsPerMemory: dl.maxFactsPerMemory ?? 6,
      minConfidence: dl.minConfidence ?? 0.55,
    };
    const peerCandidates = options.limits?.peerCandidates ?? 200;
    if (!Number.isInteger(peerCandidates) || peerCandidates < 1) {
      throw new LumindError("invalid_request", "createLumind: limits.peerCandidates must be a positive integer");
    }
    this.peerCap = peerCandidates;
    const maxActiveScan = options.limits?.maxActiveScan ?? 5000;
    if (!Number.isInteger(maxActiveScan) || maxActiveScan < 1) {
      throw new LumindError("invalid_request", "createLumind: limits.maxActiveScan must be a positive integer");
    }
    this.maxActiveScan = maxActiveScan;
  }

  private now(): string {
    return this.clock();
  }

  private async append(entity: string, entityId: string, event: string, payload: Record<string, unknown>, at: string, actor = "sdk"): Promise<void> {
    await appendLedgerAsync(this.db, { entity, entityId, event, payload, actor, at });
  }

  private rowToMemory(row: MemoryRow): Memory {
    return {
      id: row.id,
      scope: fromJson<Scope>(row.scope_json, {}),
      kind: row.kind as MemoryKind,
      content: row.content,
      contentHash: row.content_hash,
      source: fromJson<MemorySource | null>(row.source_json, null),
      validAt: row.valid_at,
      invalidAt: row.invalid_at,
      createdAt: row.created_at,
      expiredAt: row.expired_at,
      status: row.status as MemoryStatus,
      sensitivity: row.sensitivity as "normal" | "pii",
      importance: row.importance,
      metadata: fromJson<Record<string, unknown>>(row.metadata_json, {}),
      version: row.version,
      lastUsedAt: row.last_used_at,
      useCount: row.use_count,
      legalHold: row.legal_hold === 1,
      scores: fromJson<MemoryScores>(row.scores_json, emptyScores()),
    };
  }

  private async getRow(id: string): Promise<MemoryRow | null> {
    const row = await this.db.get<MemoryRow>("SELECT * FROM memories WHERE id = ?", id);
    return row ?? null;
  }

  private async getMemory(id: string): Promise<Memory | null> {
    const row = await this.getRow(id);
    return row ? this.rowToMemory(row) : null;
  }

  private async getMemoryOrThrow(id: string): Promise<Memory> {
    const memory = await this.getMemory(id);
    if (!memory) throw new LumindError("not_found", `memory ${id} not found`, { details: { id } });
    return memory;
  }

  // Scope push-down (CORE-2): requested scope keys filter on the normalized
  // columns maintained beside scope_json (migration v2), so the index does
  // the work. scope_json remains authoritative; scopeMatches stays as a
  // cheap guard on the reduced set.
  private scopeWhere(scope?: Scope): { clauses: string[]; params: string[] } {
    const columns: [keyof Scope, string][] = [
      ["userId", "scope_user_id"],
      ["agentId", "scope_agent_id"],
      ["sessionId", "scope_session_id"],
      ["orgId", "scope_org_id"],
      ["namespace", "scope_namespace"],
    ];
    const clauses: string[] = [];
    const params: string[] = [];
    for (const [key, column] of columns) {
      const value = scope?.[key];
      if (typeof value === "string" && value.length > 0) {
        clauses.push(`${column} = ?`);
        params.push(value);
      }
    }
    return { clauses, params };
  }

  private async activeMemories(scope?: Scope): Promise<Memory[]> {
    const now = this.now();
    const { clauses, params } = this.scopeWhere(scope);
    const where = ["status = 'active'", "(expired_at IS NULL OR expired_at > ?)", ...clauses].join(" AND ");
    const rows = await this.db.all(`SELECT * FROM memories WHERE ${where} ORDER BY created_at ASC, id ASC`, now, ...params) as MemoryRow[];
    return rows.map((r) => this.rowToMemory(r)).filter((m) => scopeMatches(m.scope, scope));
  }

  private reviewRow(row: ReviewRow): ReviewItem {
    return {
      id: reviewId(row.id),
      memoryId: row.memory_id,
      relatedId: row.related_id,
      kind: row.kind as ReviewKind,
      status: row.status as ReviewStatus,
      reason: row.reason,
      proposedAction: row.proposed_action as ReviewAction,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
      resolution: row.resolution,
    };
  }

  private async insertReview(args: {
    memoryId: string;
    relatedId: string | null;
    kind: ReviewKind;
    reason: string;
    proposedAction: ReviewAction;
    at: string;
  }): Promise<ReviewItem> {
    const result = await this.db.run(
      `INSERT INTO reviews (memory_id, related_id, kind, status, reason, proposed_action, created_at)
       VALUES (?, ?, ?, 'open', ?, ?, ?)`,
      args.memoryId, args.relatedId, args.kind, args.reason, args.proposedAction, args.at,
    );
    const id = reviewId(Number(result.lastInsertRowid));
    await this.append("review", id, "review.created", { kind: args.kind, memoryId: args.memoryId, relatedId: args.relatedId }, args.at);
    return {
      id,
      memoryId: args.memoryId,
      relatedId: args.relatedId,
      kind: args.kind,
      status: "open",
      reason: args.reason,
      proposedAction: args.proposedAction,
      createdAt: args.at,
      resolvedAt: null,
      resolution: null,
    };
  }

  private async insertVersion(memory: Memory, changedBy: string, reason: string, at: string): Promise<void> {
    await this.db.run(
      `INSERT INTO memory_versions (memory_id, version, content, content_hash, changed_by, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      memory.id, memory.version, memory.content, memory.contentHash, changedBy, reason, at,
    );
  }

  private async recordPolicyDecisions(memoryIdValue: string, decisions: PolicyDecision[], at: string): Promise<void> {
    for (const d of decisions) {
      await this.db.run(
        `INSERT INTO policy_decisions (memory_id, policy, decision, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)`,
        memoryIdValue, d.policy, d.decision, d.reason, "sdk", at,
      );
    }
  }

  // Successful judge calls today, counted from the ledger so the per-day cap
  // survives restarts. Skipped/failed consultations are recorded under their
  // own events and do not count.
  private async countDistillCallsToday(at: string): Promise<number> {
    const day = at.slice(0, 10);
    const row = await this.db.get<{ n: number | bigint }>(
      `SELECT COUNT(*) AS n FROM ledger_events
       WHERE event = 'memory.distilled' AND substr(at, 1, 10) = ?`,
      day,
    );
    return Number(row?.n ?? 0);
  }

  private async countJudgeCallsToday(at: string): Promise<number> {
    return countByAsync(
      this.db,
      "SELECT COUNT(*) AS n FROM ledger_events WHERE event = 'memory.contradiction_judged' AND substr(at, 1, 10) = ?",
      at.slice(0, 10),
    );
  }

  private async touch(ids: string[], at: string): Promise<void> {
    for (const id of ids) {
      await this.db.run("UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?", at, id);
    }
  }

  // ------------------------------------------------------------ embeddings

  /** The embedder in use, including whether it is the labelled fallback. */
  embeddingInfo(): EmbeddingInfo {
    return {
      modelId: this.embedding.modelId,
      dimensions: this.embedding.dimensions,
      provider: this.embedding.kind,
      fallback: this.embedding.kind === "hash",
    };
  }

  /** The token counter in use (exact BPE by default). */
  tokenizerInfo(): { id: string; exact: boolean } {
    return { id: this.tokenizer.id, exact: this.tokenizer.exact };
  }

  /** Counts of stored embeddings per model id, so a model change is visible. */
  async embeddingStatus(): Promise<EmbeddingStatus> {
    const rows = await this.db.all("SELECT model_id, COUNT(*) AS n FROM memory_embeddings GROUP BY model_id ORDER BY model_id") as { model_id: string; n: number | bigint }[];
    const models = rows.map((r) => ({ modelId: r.model_id, count: Number(r.n) }));
    const current = models.find((m) => m.modelId === this.embedding.modelId)?.count ?? 0;
    const stale = models.filter((m) => m.modelId !== this.embedding.modelId).reduce((sum, m) => sum + m.count, 0);
    const total = await countByAsync(this.db, "SELECT COUNT(*) AS n FROM memories WHERE status != 'forgotten'");
    return { ...this.embeddingInfo(), current, stale, missing: Math.max(0, total - current), models };
  }

  private encodeVector(vector: Float64Array): Uint8Array {
    return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
  }

  private decodeVector(blob: Uint8Array, dims: number): Float64Array {
    // Copy: SQLite blobs are not guaranteed to be 8-byte aligned.
    const copy = new Uint8Array(blob);
    const length = Math.min(dims, Math.floor(copy.byteLength / 8));
    return new Float64Array(copy.buffer, 0, length);
  }

  private async storeMemoryFacts(memory: Memory, at: string): Promise<void> {
    const signals = (memory.metadata as any)?.signals;
    const attrFacts = extractAttributeFacts(memory.content);
    if (!signals && attrFacts.length === 0) return;

    const sk = scopeKey(memory.scope);
    const sessionDate =
      (typeof (memory.metadata as any)?.sessionDate === "string" && (memory.metadata as any).sessionDate) ||
      (typeof (memory.metadata as any)?.timestamp === "string" && (memory.metadata as any).timestamp) ||
      null;
    const effectiveValidAt = sessionDate ?? memory.validAt;

    const add = async (
      kind: string,
      value: string,
      subject: string | null = null,
      predicate: string | null = null,
      object: string | null = null,
      confidence = 0.6,
    ) => {
      const id = `fact_${contentHash(`${memory.id}|${kind}|${subject ?? ""}|${predicate ?? ""}|${value}`).slice(0, 20)}`;
      await this.db.run(
        `INSERT OR REPLACE INTO memory_facts (id, memory_id, scope_key, kind, subject, predicate, object, value_text, valid_at, invalid_at, confidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, memory.id, sk, kind, subject, predicate, object, value, effectiveValidAt, memory.invalidAt, confidence, at,
      );
    };

    // Single-valued attribute facts: invalidate older active row for the same (scope, subject, predicate).
    for (const f of attrFacts) {
      await this.db.run(
        `UPDATE memory_facts SET invalid_at = ?
         WHERE scope_key = ? AND kind = 'attribute' AND subject = ? AND predicate = ?
           AND invalid_at IS NULL AND memory_id <> ?`,
        at, sk, f.subject, f.predicate, memory.id,
      );
      await add("attribute", f.valueText, f.subject, f.predicate, f.object, f.confidence);
    }

    // Additive signal facts: NEVER invalidate earlier memories that mention the same entity.
    if (signals) {
      for (const d of (signals.dates ?? []).slice(0, 8)) await add("date", String(d));
      for (const n of (signals.numbers ?? []).slice(0, 8)) await add("number", String(n));
      for (const e of (signals.entities ?? []).slice(0, 8)) {
        const name = String(e);
        await add("entity", name, name.toLowerCase(), "mentioned_in", memory.id, 0.6);
        const entId = `ent_${contentHash(`${sk}|entity|${name.toLowerCase()}`).slice(0, 20)}`;
        await this.db.run(
          `INSERT OR IGNORE INTO memory_entities (id, scope_key, name, kind, created_at) VALUES (?, ?, ?, ?, ?)`,
          entId, sk, name, "entity", at,
        );
      }
      for (const d of (signals.durations ?? []).slice(0, 8)) await add("duration", String(d));
      for (const t of (signals.timePhrases ?? []).slice(0, 8)) await add("time_phrase", String(t));
      const resolvedRefs = Array.isArray(signals.resolvedRefs) ? signals.resolvedRefs : [];
      if (resolvedRefs.length > 0) {
        for (const r of resolvedRefs.slice(0, 8)) {
          await add("date_normalized", String(r.date), null, "resolved_from", String(r.raw), 0.75);
        }
      } else {
        for (const d of (signals.normalizedDates ?? []).slice(0, 8)) await add("date_normalized", String(d));
      }
    }

    await this.db.run(
      `INSERT OR REPLACE INTO memory_episodes (id, memory_id, scope_key, content, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      `${memory.id}:episode`, memory.id, sk, memory.content.slice(0, 500), effectiveValidAt ?? at, at,
    );
  }

  private async storeEmbedding(memoryIdValue: string, vector: Float64Array, at: string): Promise<void> {
    await this.db.run(
      `INSERT INTO memory_embeddings (memory_id, model_id, dimensions, vector, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(memory_id, model_id) DO UPDATE SET
         dimensions = excluded.dimensions, vector = excluded.vector, created_at = excluded.created_at`,
      memoryIdValue, this.embedding.modelId, vector.length, this.encodeVector(vector), at,
    );
  }

  private async loadEmbeddings(memoryIds: readonly string[]): Promise<Map<string, Float64Array>> {
    const out = new Map<string, Float64Array>();
    if (memoryIds.length === 0) return out;
    const chunkSize = 500;
    for (let i = 0; i < memoryIds.length; i += chunkSize) {
      const chunk = memoryIds.slice(i, i + chunkSize);
      const ph = chunk.map(() => "?").join(",");
      const rows = await this.db.all<{ memory_id: string; vector: Uint8Array; dimensions: number }>(
        `SELECT memory_id, vector, dimensions FROM memory_embeddings WHERE model_id = ? AND memory_id IN (${ph})`,
        this.embedding.modelId, ...chunk,
      );
      for (const row of rows) {
        out.set(row.memory_id, this.decodeVector(row.vector, row.dimensions));
      }
    }
    return out;
  }

  private async embedTexts(texts: string[]): Promise<Float64Array[]> {
    const vectors = await this.embedding.embed(texts);
    return vectors.map(toVector);
  }

  // Projection maintenance: every memory gets a vector for the current model,
  // computed lazily in one batch and cached in memory_embeddings. Old-model rows
  // are left alone; reembed() is the explicit migration path.
  private async ensureVectors(memories: readonly Memory[]): Promise<Map<string, Float64Array>> {
    const cached = await this.loadEmbeddings(memories.map((m) => m.id));
    const missing = memories.filter((m) => !cached.has(m.id));
    if (missing.length > 0) {
      const vectors = await this.embedTexts(missing.map((m) => m.content));
      const at = this.now();
      for (let i = 0; i < missing.length; i++) {
        const m = missing[i]!;
        const vector = vectors[i] as Float64Array;
        cached.set(m.id, vector);
        await this.storeEmbedding(m.id, vector, at);
      }
    }
    return cached;
  }

  private async queryVector(query: string): Promise<Float64Array> {
    const vectors = this.embedding.embedQueries
      ? await this.embedding.embedQueries([query])
      : await this.embedTexts([query]);
    return toVector(vectors[0] as number[] | Float64Array) as Float64Array;
  }

  /**
   * Recompute embeddings for the current model. Run this after switching
   * embedding models: old vectors are ignored because they are stored under
   * their model id, and this fills in (or overwrites) the current model's rows.
   * One aggregate event is written to the ledger, never one per memory.
   */
  async reembed(opts: { force?: boolean; batchSize?: number; pruneStale?: boolean } = {}): Promise<ReembedReport> {
    const rows = await this.db.all<{ id: string; content: string }>(
      "SELECT id, content FROM memories WHERE status != 'forgotten' ORDER BY created_at, id",
    );
    const stored = await this.db.all<{ memory_id: string; model_id: string }>(
      "SELECT memory_id, model_id FROM memory_embeddings",
    );
    const current = new Set<string>();
    const fromModels = new Set<string>();
    for (const row of stored) {
      if (row.model_id === this.embedding.modelId) current.add(row.memory_id);
      else fromModels.add(row.model_id);
    }
    const todo = rows.filter((r) => opts.force || !current.has(r.id));
    const at = this.now();
    const batchSize = Math.max(1, Math.min(256, Math.floor(opts.batchSize ?? 32)));
    let embedded = 0;
    for (let start = 0; start < todo.length; start += batchSize) {
      const batch = todo.slice(start, start + batchSize);
      const vectors = await this.embedTexts(batch.map((r) => r.content));
      for (let i = 0; i < batch.length; i++) {
        const row = batch[i]!;
        await this.storeEmbedding(row.id, vectors[i] as Float64Array, at);
        embedded += 1;
      }
    }
    if (opts.pruneStale && fromModels.size > 0) {
      for (const model of fromModels) {
        await this.db.run("DELETE FROM memory_embeddings WHERE model_id = ?", model);
      }
    }
    if (embedded > 0 || fromModels.size > 0) {
      await this.append(
        "embedding",
        this.embedding.modelId,
        "embedding.reembedded",
        {
          modelId: this.embedding.modelId,
          dimensions: this.embedding.dimensions,
          provider: this.embedding.kind,
          total: rows.length,
          embedded,
          skipped: rows.length - todo.length,
          fromModels: [...fromModels],
          pruned: Boolean(opts.pruneStale),
        },
        at,
      );
    }
    return {
      ...this.embeddingInfo(),
      total: rows.length,
      embedded,
      skipped: rows.length - todo.length,
      fromModels: [...fromModels],
    };
  }

  private async adapterWrite(memory: Memory): Promise<void> {
    if (!this.adapter) return;
    try {
      await this.adapter.write(memory);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.append("projection", memory.id, "projection.sync_failed", { op: "write", memoryId: memory.id, message }, this.now());
      throw new LumindError("adapter_unavailable", `adapter write failed for ${memory.id} (ledger is committed; run reindexAdapter() to repair)`, { cause: err, details: { memoryId: memory.id, op: "write" } });
    }
  }

  private async adapterDelete(id: string): Promise<void> {
    if (!this.adapter) return;
    try {
      await this.adapter.delete(id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.append("projection", id, "projection.sync_failed", { op: "delete", memoryId: id, message }, this.now());
      throw new LumindError("adapter_unavailable", `adapter delete failed for ${id} (ledger is committed; run reindexAdapter() to repair)`, { cause: err, details: { memoryId: id, op: "delete" } });
    }
  }

  // ------------------------------------------------------------------ write


  private async persistDistilledChildren(parent: Memory, rawFacts: unknown, now: string): Promise<Memory[]> {
    const facts = parseDistilledFacts(rawFacts, {
      maxFacts: this.distillLimits.maxFactsPerMemory,
      minConfidence: this.distillLimits.minConfidence,
    });
    if (facts.length === 0) return [];

    const kept: typeof facts = [];
    for (const f of facts) {
      const h = contentHash(f.content);
      const row = await this.db.get<{ id: string }>("SELECT id FROM memories WHERE content_hash = ? AND scope_key = ? AND status = 'active' LIMIT 1", h, scopeKey(parent.scope));
      if (!row) kept.push(f);
    }
    if (kept.length === 0) return [];

    const vectors = await this.embedTexts(kept.map((f) => f.content));
    const children: Memory[] = [];

    await this.db.transaction(async () => {
      for (let i = 0; i < kept.length; i++) {
        const fact = kept[i]!;
        const hash = contentHash(fact.content);
        const id = memoryId(hash, parent.scope, now, i);
        const validAt = fact.eventDate ? (parseReferenceDate(fact.eventDate)?.toISOString() ?? parent.validAt) : parent.validAt;
        const scores = { ...emptyScores() };
        scores.quality = qualityScore(scores);
        const metadata = { ...(parent.metadata ?? {}), distilled: true, derivedFrom: parent.id, ...(fact.eventDate ? { eventDate: fact.eventDate } : {}) };
        const child: Memory = {
          id,
          scope: parent.scope,
          kind: (fact.kind ?? "semantic") as MemoryKind,
          content: fact.content,
          contentHash: hash,
          source: parent.source,
          validAt,
          invalidAt: null,
          createdAt: now,
          expiredAt: null,
          status: "active",
          sensitivity: "normal",
          importance: Math.max(parent.importance, 0.7),
          metadata,
          version: 1,
          lastUsedAt: null,
          useCount: 0,
          legalHold: parent.legalHold,
          scores,
          derivedFrom: parent.id,
        };
        await this.db.run(`INSERT INTO memories (id, scope_key, scope_json, scope_user_id, scope_agent_id, scope_session_id, scope_org_id,
            scope_namespace, kind, content, content_hash, source_json, valid_at, invalid_at,
            created_at, expired_at, status, sensitivity, importance, metadata_json, scores_json,
            version, last_used_at, use_count, legal_hold, derived_from)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, child.id,
          scopeKey(child.scope),
          JSON.stringify(child.scope),
          child.scope.userId ?? null,
          child.scope.agentId ?? null,
          child.scope.sessionId ?? null,
          child.scope.orgId ?? null,
          child.scope.namespace ?? null,
          child.kind,
          child.content,
          child.contentHash,
          JSON.stringify(child.source ?? null),
          child.validAt,
          child.invalidAt,
          child.createdAt,
          child.expiredAt,
          child.status,
          child.sensitivity,
          child.importance,
          JSON.stringify(child.metadata),
          JSON.stringify(child.scores),
          child.version,
          child.lastUsedAt,
          child.useCount,
          child.legalHold ? 1 : 0,
          child.derivedFrom ?? null,);
        await this.insertVersion(child, "distiller", "distilled from parent memory", now);
        const vec = vectors[i] as Float64Array | undefined;
        if (vec) await this.storeEmbedding(child.id, vec, now);
        try { await this.storeMemoryFacts(child, now); } catch { /* best-effort */ }
        if (fact.subject && fact.predicate && fact.object) {
          const fid = `fact_${contentHash(`${child.id}|triple|${fact.subject}|${fact.predicate}|${fact.object}`).slice(0, 20)}`;
          try {
            await this.db.run(`INSERT OR REPLACE INTO memory_facts (id, memory_id, scope_key, kind, subject, predicate, object, value_text, valid_at, invalid_at, confidence, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, fid, child.id, scopeKey(child.scope), "triple", fact.subject, fact.predicate, fact.object, fact.object, child.validAt, null, fact.confidence ?? 0.7, now);
          } catch { /* ignore */ }
        }
        try {
          await this.db.run("INSERT INTO memory_edges (from_memory, to_memory, relation, reason, created_at) VALUES (?, ?, 'distilled_from', ?, ?)", child.id, parent.id, "llm fact distillation", now);
        } catch { /* ignore */ }
        children.push(child);
      }
      if (children.length > 0) {
        await this.append("memory", parent.id, "memory.distilled", { count: children.length, childIds: children.map((c) => c.id) }, now);
      }
    });

    return children;
  }
  /**
   * Summarize one conversation session into a single observation memory via the
   * injected `sessionObserver` (opt-in, zero network by default). Raw turns are
   * never modified. Observer failures are fail-closed: no memory is stored, a
   * `memory.observe_failed` ledger event is appended, and `null` is returned.
   */
  async observeSession(input: {
    sessionId: string;
    turns: { speaker?: string | null; role?: string | null; content: string }[];
    referenceDate?: string | null;
    scope?: Scope;
    sourceMemoryIds?: string[];
  }): Promise<Memory | null> {
    if (!this.sessionObserver) {
      throw new LumindError("invalid_request", "observeSession: no sessionObserver was configured in createLumind");
    }
    if (!input || typeof input.sessionId !== "string" || input.sessionId.trim().length === 0) {
      throw new LumindError("invalid_request", "observeSession: sessionId must be a non-empty string");
    }
    if (!Array.isArray(input.turns) || input.turns.length === 0) {
      throw new LumindError("invalid_request", "observeSession: turns must be a non-empty array");
    }
    const now = this.now();
    const scope = input.scope ?? {};
    const referenceDate = input.referenceDate ?? null;
    const transcript = input.turns
      .map((t) => `${t.speaker ? `${t.speaker}: ` : t.role ? `${t.role}: ` : ""}${String(t.content ?? "").trim()}`)
      .filter((line) => line.length > 0)
      .join("\n")
      .slice(0, 14_000);
    let text = "";
    try {
      text = (await this.sessionObserver({
        sessionId: input.sessionId,
        turns: input.turns,
        referenceDate,
        resolvedDates: collectResolvedDateAnchors(transcript, referenceDate),
      }) ?? "").trim();
    } catch (err) {
      await this.append("session", input.sessionId, "memory.observe_failed", { message: err instanceof Error ? err.message : String(err) }, now);
      return null;
    }
    if (!text) {
      await this.append("session", input.sessionId, "memory.observe_failed", { message: "observer returned empty text" }, now);
      return null;
    }
    const content = text.slice(0, 2000);
    const hash = contentHash(content);
    const id = memoryId(hash, scope, now, 0);
    const existing = await this.getMemory(id);
    if (existing) return existing;
    const validAt = (referenceDate ? parseReferenceDate(referenceDate)?.toISOString() : undefined) ?? now;
    const scores = { ...emptyScores() };
    scores.quality = qualityScore(scores);
    const memory: Memory = {
      id,
      scope,
      kind: "episodic",
      content,
      contentHash: hash,
      source: { kind: "chat" },
      validAt,
      invalidAt: null,
      createdAt: now,
      expiredAt: null,
      status: "active",
      sensitivity: "normal",
      importance: 0.7,
      metadata: { observation: true, sessionId: input.sessionId, ...(referenceDate ? { sessionDate: referenceDate } : {}) },
      version: 1,
      lastUsedAt: null,
      useCount: 0,
      legalHold: false,
      scores,
      derivedFrom: null,
    };
    const [vector] = await this.embedTexts([content]);
    const sourceIds: string[] = [];
    for (const sid of (input.sourceMemoryIds ?? [])) {
      if (typeof sid === "string" && (await this.getMemory(sid)) !== null) sourceIds.push(sid);
    }
    await this.db.transaction(async () => {
      await this.db.run(`INSERT INTO memories (id, scope_key, scope_json, scope_user_id, scope_agent_id, scope_session_id, scope_org_id,
         scope_namespace, kind, content, content_hash, source_json, valid_at, invalid_at,
         created_at, expired_at, status, sensitivity, importance, metadata_json, scores_json,
         version, last_used_at, use_count, legal_hold, derived_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, memory.id,
        scopeKey(memory.scope),
        JSON.stringify(memory.scope),
        memory.scope.userId ?? null,
        memory.scope.agentId ?? null,
        memory.scope.sessionId ?? null,
        memory.scope.orgId ?? null,
        memory.scope.namespace ?? null,
        memory.kind,
        memory.content,
        memory.contentHash,
        JSON.stringify(memory.source ?? null),
        memory.validAt,
        memory.invalidAt,
        memory.createdAt,
        memory.expiredAt,
        memory.status,
        memory.sensitivity,
        memory.importance,
        JSON.stringify(memory.metadata),
        JSON.stringify(memory.scores),
        memory.version,
        memory.lastUsedAt,
        memory.useCount,
        memory.legalHold ? 1 : 0,
        null,);
      await this.insertVersion(memory, "session-observer", "session observation", now);
      if (vector) await this.storeEmbedding(memory.id, vector, now);
      try { await this.storeMemoryFacts(memory, now); } catch { /* best-effort */ }
      for (const sid of sourceIds) {
        try {
          await this.db.run("INSERT INTO memory_edges (from_memory, to_memory, relation, reason, created_at) VALUES (?, ?, 'summarizes_session', ?, ?)", memory.id, sid, `observation of session ${input.sessionId}`, now);
        } catch { /* ignore */ }
      }
      await this.append("memory", memory.id, "memory.observed", { sessionId: input.sessionId, sourceIds, memoryId: memory.id }, now);
    });
    await this.adapterWrite(memory);
    return memory;
  }
  /**
   * Store a memory and run the write path: policy, dedupe, contradiction check,
   * scoring, ledger append, adapter mirror. Idempotent for identical content in
   * the same scope. Near duplicates and contradictions create review items;
   * they never merge or invalidate anything automatically.
   */
  async remember(input: RememberInput, opts: RememberOptions = {}): Promise<RememberResult> {
    const now = this.now();
    if (!input || typeof input.content !== "string" || input.content.trim().length === 0) {
      throw new LumindError("invalid_request", "remember: content must be a non-empty string");
    }
    if (opts.contradiction === "judge" && !this.contradictionJudge) {
      throw new LumindError(
        "invalid_request",
        "remember: contradiction \"judge\" requested but no contradictionJudge was configured in createLumind",
      );
    }
    const scope = input.scope ?? {};
    const outcome = evaluateWritePolicy(input, this.policy, now, this.tokenizer);
    if (!outcome.allowed) {
      const deny = outcome.decisions.find((d) => d.decision === "deny");
      const code = deny?.policy === "size" ? "budget_exceeded" : "policy_denied";
      throw new LumindError(code, `remember blocked by policy: ${deny?.reason ?? "denied"}`, {
        details: outcome.decisions,
      });
    }

    const hash = contentHash(outcome.content);
    const sk = scopeKey(scope);
    const sessionDate =
      (typeof (input.metadata as any)?.sessionDate === "string" ? (input.metadata as any).sessionDate : null) ||
      (typeof (input.metadata as any)?.timestamp === "string" ? (input.metadata as any).timestamp : null);
    const extracted = extractEvidenceSignals(outcome.content, input.validAt ?? sessionDate ?? now);
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    const hasSignal =
      extracted.dates.length > 0 ||
      extracted.numbers.length > 0 ||
      extracted.entities.length > 0 ||
      extracted.timePhrases.length > 0 ||
      extracted.durations.length > 0 ||
      extracted.normalizedDates.length > 0;
    if (!metadata.signals && hasSignal) {
      metadata.signals = extracted;
    }
    const dupRow = await this.db.get(`SELECT * FROM memories
         WHERE content_hash = ? AND scope_key = ? AND status = 'active'
           AND (expired_at IS NULL OR expired_at > ?)`, hash, sk, now) as MemoryRow | undefined;
    if (dupRow) {
      const existing = this.rowToMemory(dupRow);
      await this.append("memory", existing.id, "memory.duplicate_detected", { contentHash: hash, scopeKey: sk, method: "exact" }, now);
      return { memory: existing, duplicateOf: existing.id, contradictions: [], reviewItems: [], peerCapHit: false, peersCompared: 0 };
    }

    const collision = await countByAsync(this.db, "SELECT COUNT(*) AS n FROM memories WHERE content_hash = ? AND scope_key = ?", hash, sk);
    const id = memoryId(hash, scope, now, collision);

    // Compare against active memories in the same scope, capped. Never mutate them.
    // Hitting the cap is reported (result + ledger), not silent (CORE-2).
    const allPeers = await this.activeMemories(scope);
    const peerCapHit = allPeers.length > this.peerCap;
    const peers = allPeers.slice(0, this.peerCap);
    let bestDup: { memory: Memory; method: string; score: number; reason: string } | null = null;
    let contradictions: ContradictionCandidate[] = [];
    let contradictionScore = 0;
    // One entry per rules candidate the judge path touched (judged, skipped or
    // failed-closed); replayed into the ledger inside the write transaction.
    const judgeEvents: {
      candidate: ContradictionCandidate;
      status: "judged" | "skipped_budget" | "failed_closed";
      verdict?: { contradicts: boolean; kind: string | null; confidence: number | null; reason: string | null };
      limit?: "per-write" | "per-day";
    }[] = [];

    // Reuse cached embeddings for peers so remember() runs O(1) embedding
    // calls per write instead of re-embedding up to peerCap peers with ONNX
    // on every single write.
    const cachedPeerVectors = await this.loadEmbeddings(peers.map((p) => p.id));
    const missingPeers = peers.filter((p) => !cachedPeerVectors.has(p.id));
    const textsToEmbed = [outcome.content, ...missingPeers.map((p) => p.content)];
    const newlyEmbedded = await this.embedTexts(textsToEmbed);
    const contentVector = newlyEmbedded[0] as Float64Array;
    const vectorByText = new Map<string, Float64Array>();
    vectorByText.set(outcome.content, contentVector);
    for (const peer of peers) {
      const vec = cachedPeerVectors.get(peer.id);
      if (vec && !vectorByText.has(peer.content)) vectorByText.set(peer.content, vec);
    }
    missingPeers.forEach((peer, idx) => {
      const vec = newlyEmbedded[idx + 1] as Float64Array;
      if (vec && !vectorByText.has(peer.content)) vectorByText.set(peer.content, vec);
    });
    const similarity = (a: string, b: string): number => {
      const va = vectorByText.get(a);
      const vb = vectorByText.get(b);
      return va && vb ? cosine(va, vb) : cosine(embed(a), embed(b));
    };
    const embeddingLabel = `${this.embedding.kind}:${this.embedding.modelId}`;

    for (const peer of peers) {
      if (opts.dedupe !== "off") {
        const dup = checkDuplicateCascade(outcome.content, peer.content, false, opts.dedupe ?? "cascade", {
          similarity,
          label: embeddingLabel,
        });
        if (dup.isDuplicate && (!bestDup || dup.score > bestDup.score)) {
          bestDup = { memory: peer, method: dup.method, score: dup.score, reason: dup.reason };
        }
      }
      if (opts.contradiction !== "off") {
        const check = checkContradiction(outcome.content, peer.content, undefined, { similarity, label: embeddingLabel });
        if (check.candidate) {
          contradictionScore = Math.max(contradictionScore, check.confidence);
          contradictions.push({
            memoryId: peer.id,
            newerId: id,
            kind: check.kind === "update" ? "update" : "contradiction",
            confidence: round(check.confidence, 3),
            reason: check.reason,
          });
        }
      }
    }

    // Optional judge pass (CORE-3): rules already ran as the prefilter, so the
    // judge only sees flagged candidates. Active when a judge was configured
    // and this write did not opt out with "flag"/"off". The judge can clear or
    // confirm a candidate; it can never invalidate anything. Over the caps, or
    // on a throwing/malformed judge, the rules candidate is kept (fail-closed)
    // and the skip/failure is recorded in the ledger.
    if (this.contradictionJudge && opts.contradiction !== "flag" && opts.contradiction !== "off" && contradictions.length > 0) {
      const judge = this.contradictionJudge;
      const callsToday = await this.countJudgeCallsToday(now);
      let callsThisWrite = 0;
      const kept: ContradictionCandidate[] = [];
      for (const candidate of contradictions) {
        if (callsThisWrite >= this.judgeLimits.maxPerWrite || callsToday + callsThisWrite >= this.judgeLimits.maxPerDay) {
          judgeEvents.push({
            candidate,
            status: "skipped_budget",
            limit: callsThisWrite >= this.judgeLimits.maxPerWrite ? "per-write" : "per-day",
          });
          kept.push(candidate);
          continue;
        }
        const peer = peers.find((p) => p.id === candidate.memoryId);
        const existingContent = peer?.content ?? (await this.getMemory(candidate.memoryId))?.content ?? "";
        let verdict: { contradicts: boolean; kind?: unknown; confidence?: unknown; reason?: unknown };
        try {
          const raw = await judge({
            newerContent: outcome.content,
            existingContent,
            existingMemoryId: candidate.memoryId,
            ruleKind: candidate.kind,
            ruleConfidence: candidate.confidence,
            ruleReason: candidate.reason,
          });
          if (!raw || typeof raw !== "object" || typeof (raw as { contradicts?: unknown }).contradicts !== "boolean") {
            throw new Error("malformed judge verdict");
          }
          verdict = raw as typeof verdict;
        } catch {
          judgeEvents.push({ candidate, status: "failed_closed" });
          kept.push(candidate);
          continue;
        }
        callsThisWrite += 1;
        judgeEvents.push({
          candidate,
          status: "judged",
          verdict: {
            contradicts: verdict.contradicts,
            kind: verdict.kind === "update" || verdict.kind === "contradiction" ? verdict.kind : null,
            confidence:
              typeof verdict.confidence === "number" && Number.isFinite(verdict.confidence) ? verdict.confidence : null,
            reason: typeof verdict.reason === "string" ? verdict.reason : null,
          },
        });
        if (!verdict.contradicts) continue;
        kept.push({
          ...candidate,
          kind: verdict.kind === "update" || verdict.kind === "contradiction" ? verdict.kind : candidate.kind,
          confidence:
            typeof verdict.confidence === "number" && Number.isFinite(verdict.confidence)
              ? round(clamp01(verdict.confidence), 3)
              : candidate.confidence,
          reason: `judge: ${typeof verdict.reason === "string" && verdict.reason.trim().length > 0 ? verdict.reason.trim() : candidate.reason}`,
          source: "judge",
        });
      }
      contradictions = kept;
      contradictionScore = kept.reduce((max, c) => Math.max(max, c.confidence), 0);
    }

    const piiScore = scanPii(input.content).length > 0 ? 1 : 0;
    const scores: MemoryScores = {
      duplicate: bestDup ? round(bestDup.score, 3) : 0,
      contradiction: round(contradictionScore, 3),
      staleness: 0,
      pii: piiScore,
      missingSource: input.source ? 0 : 0.5,
      quality: 0,
    };
    scores.quality = round(qualityScore(scores), 3);

    const importance = clamp01(input.importance ?? 0.5);
    const validAt = input.validAt ?? now;
    const legalHold = Boolean(input.legalHold || this.policy.legalHold);

    const result = await this.db.transaction(async () => {
      await this.db.run(`INSERT INTO memories
           (id, scope_key, scope_json, scope_user_id, scope_agent_id, scope_session_id, scope_org_id,
            scope_namespace, kind, content, content_hash, source_json, valid_at, invalid_at,
            created_at, expired_at, status, sensitivity, importance, metadata_json, scores_json,
            version, last_used_at, use_count, legal_hold)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 1, NULL, 0, ?)`, id,
          sk,
          JSON.stringify(scope),
          scope.userId ?? null,
          scope.agentId ?? null,
          scope.sessionId ?? null,
          scope.orgId ?? null,
          scope.namespace ?? null,
          input.kind ?? "semantic",
          outcome.content,
          hash,
          input.source ? JSON.stringify(input.source) : null,
          validAt,
          input.invalidAt ?? null,
          now,
          outcome.expiresAt,
          outcome.sensitivity,
          importance,
          JSON.stringify(metadata),
          JSON.stringify(scores),
          legalHold ? 1 : 0,);

      const memory: Memory = {
        id,
        scope,
        kind: input.kind ?? "semantic",
        content: outcome.content,
        contentHash: hash,
        source: input.source ?? null,
        validAt,
        invalidAt: input.invalidAt ?? null,
        createdAt: now,
        expiredAt: outcome.expiresAt,
        status: "active",
        sensitivity: outcome.sensitivity,
        importance,
        metadata,
        version: 1,
        lastUsedAt: null,
        useCount: 0,
        legalHold,
        scores,
      };
      await this.insertVersion(memory, "sdk", "initial write", now);
      await this.storeEmbedding(memory.id, contentVector, now);
      try { await this.storeMemoryFacts(memory, now); } catch { /* best-effort graph facts */ }
      await this.recordPolicyDecisions(id, outcome.decisions, now);

      const reviewItems: ReviewItem[] = [];
      if (bestDup) {
        reviewItems.push(
          await this.insertReview({
            memoryId: id,
            relatedId: bestDup.memory.id,
            kind: "duplicate",
            reason: `possible duplicate (${bestDup.method} ${bestDup.score.toFixed(2)}): ${bestDup.reason}`,
            proposedAction: "forget",
            at: now,
          }),
        );
      }
      for (const c of contradictions) {
        await this.db.run("INSERT INTO memory_edges (from_memory, to_memory, relation, reason, created_at) VALUES (?, ?, 'contradicts', ?, ?)", c.newerId, c.memoryId, `${c.kind}: ${c.reason}`, now);
        // Update only the staleness projection on the older row. Status, content
        // and validity are untouched: contradiction never invalidates by itself.
        const older = await this.getMemory(c.memoryId);
        if (older) {
          const ageDays = Math.max(0, (Date.parse(now) - Date.parse(older.createdAt)) / 86_400_000);
          const stale = round(Math.max(older.scores.staleness, stalenessScore(c.kind, c.confidence, ageDays)), 3);
          await this.db.run("UPDATE memories SET scores_json = ? WHERE id = ?", JSON.stringify({ ...older.scores, staleness: stale }), older.id);
        }
        reviewItems.push(
          await this.insertReview({
            memoryId: c.memoryId,
            relatedId: c.newerId,
            kind: "contradiction",
            reason:
              c.source === "judge"
                ? `${c.kind} candidate (${c.confidence.toFixed(2)}, judge): ${c.reason}`
                : `${c.kind} candidate (${c.confidence.toFixed(2)}, heuristic): ${c.reason}`,
            proposedAction: "supersede",
            at: now,
          }),
        );
        await this.append("memory", c.memoryId, "memory.contradiction_flagged", { by: c.newerId, kind: c.kind, confidence: c.confidence, source: c.source ?? "rules" }, now);
      }
      for (const je of judgeEvents) {
        const event =
          je.status === "judged"
            ? "memory.contradiction_judged"
            : je.status === "skipped_budget"
              ? "memory.contradiction_judge_skipped"
              : "memory.contradiction_judge_failed";
        await this.append("memory", je.candidate.memoryId, event, {
          by: je.candidate.newerId,
          source: "judge",
          ...(je.verdict ? { verdict: je.verdict } : {}),
          ...(je.limit ? { limit: je.limit, code: "budget_exceeded" } : {}),
          ...(je.status === "failed_closed" ? { reason: "judge error or malformed verdict; rules candidate kept" } : {}),
        }, now);
      }

      await this.append("memory", id, "memory.remembered", {
        kind: memory.kind,
        scopeKey: sk,
        contentHash: hash,
        source: input.source ?? null,
        sensitivity: outcome.sensitivity,
        expiresAt: outcome.expiresAt,
        duplicateOf: bestDup?.memory.id ?? null,
        contradictions: contradictions.length,
        peerCapHit,
        peersCompared: peers.length,
      }, now);

      return { memory, reviewItems };
    });

    await this.adapterWrite(result.memory);

    let distilled: Memory[] | undefined;
    if (this.memoryDistiller && opts.distill !== false && result.memory.content.length >= 20) {
      const callsToday = await this.countDistillCallsToday(now);
      if (callsToday >= this.distillLimits.maxPerDay) {
        await this.append("memory", result.memory.id, "memory.distill_skipped", { reason: "maxPerDay", callsToday, limit: this.distillLimits.maxPerDay }, now);
      } else {
        try {
          let previousTurn: string | null = null;
          const meta = result.memory.metadata as Record<string, unknown> | undefined;
          const chunkParent = typeof meta?.chunkParent === "string" ? meta.chunkParent : null;
          const chunkIndex = typeof meta?.chunkIndex === "number" ? meta.chunkIndex : null;
          if (chunkParent && chunkIndex && chunkIndex > 0) {
            const prev = await this.db.get<{ content: string }>("SELECT content FROM memories WHERE status = 'active' AND json_extract(metadata_json, '$.chunkParent') = ? AND json_extract(metadata_json, '$.chunkIndex') = ? LIMIT 1", chunkParent, chunkIndex - 1);
            previousTurn = prev?.content?.slice(0, 500) ?? null;
          }
          const refDate = (typeof meta?.sessionDate === "string" ? meta.sessionDate : null) ?? result.memory.validAt ?? null;
          const raw = await this.memoryDistiller({
            memoryId: result.memory.id,
            content: result.memory.content,
            role: typeof meta?.role === "string" ? meta.role : null,
            referenceDate: refDate,
            previousTurn,
            resolvedDates: collectResolvedDateAnchors(result.memory.content, refDate),
          });
          distilled = await this.persistDistilledChildren(result.memory, raw, now);
        } catch (err) {
          await this.append("memory", result.memory.id, "memory.distill_failed", { message: err instanceof Error ? err.message : String(err) }, now);
        }
      }
    }

    return {
      memory: result.memory,
      duplicateOf: bestDup ? (bestDup as { memory: Memory }).memory.id : null,
      contradictions,
      reviewItems: result.reviewItems,
      peerCapHit,
      peersCompared: peers.length,
      ...(distilled && distilled.length > 0 ? { distilled } : {}),
    };
  }

  // ------------------------------------------------------------------- read

  /**
   * Raw ranked retrieval (BM25 + embedding cosine, conditional RRF).
   * No packing and no contradiction suppression; use pack() for context.
   * Returned hits count as usage for retention.
   */
  async recall(request: RecallRequest): Promise<RecallHit[]> {
    if (!request || typeof request.query !== "string" || request.query.trim().length === 0) {
      throw new LumindError("invalid_request", "recall: query must be a non-empty string");
    }
    const k = Math.max(1, Math.min(100, Math.floor(request.k ?? 10)));
    const now = this.now();
    let memories = await this.activeMemories(request.scope);
    if (request.includeNonActive) {
      const { clauses, params } = this.scopeWhere(request.scope);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = await this.db.all<MemoryRow>(`SELECT * FROM memories ${where}`, ...params);
      memories = rows.map((r) => this.rowToMemory(r));
    }
    if (request.kinds && request.kinds.length > 0) {
      memories = memories.filter((m) => request.kinds?.includes(m.kind));
    }
    if (memories.length > this.maxActiveScan) memories = memories.slice(0, this.maxActiveScan);
    const byMemory = await this.ensureVectors(memories);
    const query = await this.queryVector(request.query);
    const ranking = rankMemories(request.query, memories, "auto", { query, byMemory });
    const hits: RecallHit[] = ranking.ordered.slice(0, k).map((r) => ({
      memory: r.memory,
      score: round(r.score, 4),
      paths: { bm25: round(r.bm25, 3), vector: round(r.vector, 3) },
      reason: `${ranking.method}: rank ${r.bm25Rank === 0 ? "-" : r.bm25Rank} by bm25, ${r.vectorRank === 0 ? "-" : r.vectorRank} by vector`,
    }));
    if (!request.includeNonActive) await this.touch(hits.map((h) => h.memory.id), now);
    return hits;
  }

  /**
   * Remember a long document by splitting it into chunks with parent/index metadata.
   * Neighbor expansion in pack() can pull adjacent chunks when one is selected.
   */
  async rememberChunked(
    input: RememberInput & { chunk?: { maxChars?: number; overlapChars?: number } },
    opts: RememberOptions = {},
  ): Promise<RememberResult[]> {
    const maxChars = Math.max(200, Math.floor(input.chunk?.maxChars ?? 1800));
    const overlap = Math.max(0, Math.floor(input.chunk?.overlapChars ?? 0));
    const content = input.content ?? "";
    if (content.length <= maxChars) return [await this.remember(input, opts)];
    const units = content.split(/\n{2,}|\n/).map((s) => s.trim()).filter(Boolean);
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
          const step = Math.max(1, maxChars - overlap);
          for (let i = 0; i < u.length; i += step) {
            const part = u.slice(i, i + maxChars).trim();
            if (part) chunks.push(part);
            if (i + maxChars >= u.length) break;
          }
          buf = "";
        }
      }
    }
    flush();
    const parent = requestId(`chunk|${content.slice(0, 200)}|${content.length}`);
    const out: RememberResult[] = [];
    for (let i = 0; i < chunks.length; i++) {
      out.push(await this.remember({
        ...input,
        content: chunks[i]!,
        metadata: { ...(input.metadata ?? {}), chunkParent: parent, chunkIndex: i, totalChunks: chunks.length },
      }, opts));
    }
    return out;
  }

  /**
   * Compile a token-budgeted context. Quota sections are filled first, then
   * leftover goes to relevance; contradictions are suppressed (newer wins);
   * placement decides where the best items land. Returns the context plus a
   * manifest with tokens, prompt-cache-aware cost and a reason per item in/out.
   */
  async pack(request: PackRequest): Promise<PackedContext> {
    const now = this.now();
    if (!request || typeof request.query !== "string" || request.query.trim().length === 0) {
      throw new LumindError("invalid_request", "pack: query must be a non-empty string");
    }
    if (!Number.isFinite(request.budgetTokens) || request.budgetTokens < 8) {
      throw new LumindError("invalid_request", "pack: budgetTokens must be a number >= 8");
    }
    if (request.budgetTokens > 1_000_000) {
      throw new LumindError("budget_exceeded", "pack: budgetTokens above the local MVP limit (1,000,000)");
    }

    const scope = request.scope;
    const allActive = await this.activeMemories(scope);
    const scanCapped = allActive.length > this.maxActiveScan;
    const active = scanCapped ? allActive.slice(0, this.maxActiveScan) : allActive;
    const byMemory = await this.ensureVectors(active);
    const queryVector = await this.queryVector(request.query);
    const ranking = rankMemories(request.query, active, request.hybrid ?? "auto", { query: queryVector, byMemory });
    const k = Math.max(1, Math.min(500, Math.floor(request.k ?? 50)));
    const base = ranking.ordered.slice(0, k);

    // Optional adapter as an extra candidate source. The merge is a simple RRF
    // of the local ranking and the adapter ranking, not a learned reranker.
    // Capability negotiation: an adapter without vector search is skipped here
    // rather than silently misused (assertAdapterCapability throws where a
    // caller explicitly requires the capability).
    let adapterHits: AdapterHit[] = [];
    if (this.adapter && this.adapter.capabilities.vectorSearch) {
      try {
        adapterHits = await this.adapter.search(request.query, { scope }, k);
      } catch (err) {
        throw new LumindError("adapter_unavailable", "adapter search failed", { cause: err });
      }
    }
    const adapterRank = new Map(adapterHits.map((h, i) => [h.memoryId, i + 1]));
    const mergedOrder = adapterHits.length > 0
      ? [...rrfFuse([base.map((r) => r.memory.id), adapterHits.map((h) => h.memoryId)]).entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([id]) => id)
      : base.map((r) => r.memory.id);
    const byId = new Map(base.map((r) => [r.memory.id, r]));
    for (const hit of adapterHits) {
      if (!byId.has(hit.memoryId)) {
        const memory = await this.getMemory(hit.memoryId);
        if (memory && memory.status === "active" && scopeMatches(memory.scope, scope)) {
          if (!byMemory.has(memory.id)) {
            const [vector] = await this.embedTexts([memory.content]);
            byMemory.set(memory.id, vector as Float64Array);
          }
          byId.set(hit.memoryId, {
            memory,
            score: round(hit.score, 4),
            bm25: 0,
            vector: 0,
            bm25Rank: 0,
            vectorRank: 0,
          });
        }
      }
    }
    const candidates = mergedOrder
      .map((id, i) => {
        const r = byId.get(id);
        if (!r) return null;
        return { memory: r.memory, score: r.score, bm25: r.bm25, vector: r.vector, rank: i + 1 };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);

    // Phase 1: deterministic (or injected) query decomposition + multi-query RRF fusion.
    // Keeps main-query ranking dominant; sub-query hits are capped and score-discounted.
    let subQueries: string[] = [];
    let decomposerUsed = false;
    if (request.decompose !== "off" && active.length > 0) {
      if (this.queryDecomposer) {
        try {
          const raw = await this.queryDecomposer(request.query);
          subQueries = sanitizeSubQueries(request.query, raw, this.maxSubQueries);
          decomposerUsed = subQueries.length > 0;
        } catch {
          subQueries = [];
          decomposerUsed = false;
        }
      }
      if (subQueries.length === 0) {
        subQueries = decomposeQuery(request.query, this.maxSubQueries);
      }
    } else {
      subQueries = [];
    }
    if (subQueries.length > 0 && active.length > 0) {
      const subVectors = this.embedding.embedQueries
        ? await this.embedding.embedQueries(subQueries)
        : await this.embedTexts(subQueries);
      const perSub = active.length >= 60 ? 8 : 10;
      let added = 0;
      const maxAdded = 16;
      for (let i = 0; i < subQueries.length; i++) {
        const q = subQueries[i]!;
        const qvRaw = subVectors[i] as number[] | Float64Array | undefined;
        const qv = qvRaw ? toVector(qvRaw) : undefined;
        if (!qv) continue;
        const subRank = rankMemories(q, active, request.hybrid ?? "auto", { query: qv, byMemory });
        const hits = subRank.ordered.filter((r) => r.bm25 > 0 || r.vector >= 0.30).slice(0, perSub);
        for (const r of hits) {
          if (added >= maxAdded) break;
          const existing = candidates.find((c) => c.memory.id === r.memory.id);
          const discounted = round(r.score * 0.78, 4);
          if (existing) {
            if (discounted > existing.score) existing.score = discounted;
          } else {
            candidates.push({ memory: r.memory, score: discounted, bm25: r.bm25, vector: r.vector, rank: candidates.length + 1 });
            added++;
          }
        }
        if (added >= maxAdded) break;
      }
      if (added > 0) {
        candidates.sort((a, b) => b.score - a.score || b.bm25 - a.bm25 || a.memory.id.localeCompare(b.memory.id));
        candidates.forEach((c, i) => { c.rank = i + 1; });
      }
    }
    // Multi-route fact/entity/temporal retrieval fusion (intent-routed,
    // distractor-resistant, strictly capped per route, zero N+1).
    const plan = planQuery(request.query);
    const activeById = new Map(active.map((m) => [m.id, m]));
    const isLargePool = active.length >= 60;
    const GENERIC_FACT_TERMS = new Set([
      "new", "old", "good", "bad", "great", "best", "nice", "big", "small",
      "work", "working", "help", "find", "look", "looking", "need", "needs",
      "want", "wants", "try", "trying", "use", "used", "using", "kind", "type",
      "recent", "recently", "past", "ago", "many", "much", "different", "sure",
      "think", "thinking", "know", "like", "liked", "lot", "way", "ways",
      "thing", "things", "give", "gave", "tell", "told", "show", "make", "made",
    ]);
    try {
      const factTerms = plan.coreTerms
        .filter((t) => t.length >= 3 && !GENERIC_FACT_TERMS.has(t))
        .slice(0, 8);
      if (factTerms.length > 0) {
        if (candidates.length > 0) {
          const ids = candidates.map((c) => c.memory.id);
          const byIdFacts = new Map<string, string[]>();
          const chunkSize = 400;
          for (let i = 0; i < ids.length; i += chunkSize) {
            const slice = ids.slice(i, i + chunkSize);
            const ph = slice.map(() => "?").join(",");
            const factRows = await this.db.all(`SELECT memory_id, value_text, object FROM memory_facts WHERE memory_id IN (${ph}) AND invalid_at IS NULL`, ...slice) as { memory_id: string; value_text: string | null; object: string | null }[];
            for (const r of factRows) {
              const arr = byIdFacts.get(r.memory_id) ?? [];
              if (r.value_text) arr.push(r.value_text.toLowerCase());
              if (r.object && !r.object.startsWith("mem_")) arr.push(r.object.toLowerCase());
              byIdFacts.set(r.memory_id, arr);
            }
          }
          for (const c of candidates) {
            const vals = byIdFacts.get(c.memory.id);
            if (!vals || vals.length === 0) continue;
            let hits = 0;
            for (const qt of factTerms) if (vals.some((v) => v.includes(qt))) hits++;
            if (hits > 0) c.score = round(c.score + Math.min(0.08, hits * 0.025), 4);
          }
        }

        // Intent-scoped fact kinds: target the most discriminative table slice per query intent.
        const factKinds =
          plan.intent === "temporal_diff" || plan.intent === "temporal_order" || plan.intent === "temporal_when"
            ? ["entity", "attribute", "date", "date_normalized", "duration"]
            : plan.wantsCount
              ? ["entity", "attribute", "duration", "number"]
              : ["entity", "attribute"];
        const kindPh = factKinds.map(() => "?").join(",");
        const minDistinctHits = 1;
        const routeLimit = isLargePool ? 8 : 12;

        const { clauses, params } = this.scopeWhere(scope);
        const scopeSql = clauses.length ? clauses.map((cl) => `m.${cl}`).join(" AND ") : "1=1";
        const factConds = factTerms.map(() => "(LOWER(f.value_text) LIKE ? OR LOWER(COALESCE(f.object, '')) LIKE ?)").join(" OR ");
        const likeParams = factTerms.flatMap((t) => [`%${t}%`, `%${t}%`]);
        const factCandidates = await this.db.all(`SELECT f.memory_id AS id, COUNT(*) AS hit_count
             FROM memory_facts f
             JOIN memories m ON m.id = f.memory_id
             WHERE f.invalid_at IS NULL
               AND f.kind IN (${kindPh})
               AND (${factConds})
               AND m.status = 'active'
               AND (${scopeSql})
             GROUP BY f.memory_id
             HAVING COUNT(*) >= ?
             ORDER BY hit_count DESC
             LIMIT ${routeLimit}`, ...factKinds, ...likeParams, ...params, minDistinctHits) as { id: string; hit_count: number | bigint }[];

        const seenIds = new Set(candidates.map((c) => c.memory.id));
        const maxHits = Math.max(1, ...factCandidates.map((r) => Number(r.hit_count)));
        const missingMems: Memory[] = [];
        for (const row of factCandidates) {
          const id = String(row.id);
          if (seenIds.has(id)) continue;
          const mem = activeById.get(id) ?? await this.getMemory(id);
          if (!mem || mem.status !== "active" || !scopeMatches(mem.scope, scope)) continue;
          if (!byMemory.has(mem.id)) missingMems.push(mem);
          const normHit = Number(row.hit_count) / maxHits;
          candidates.push({ memory: mem, score: round(0.25 + 0.25 * normHit, 4), bm25: 0, vector: 0, rank: candidates.length + 1 });
          seenIds.add(id);
        }
        if (missingMems.length > 0) {
          const vecs = await this.embedTexts(missingMems.map((m) => m.content));
          missingMems.forEach((m, idx) => byMemory.set(m.id, vecs[idx] as Float64Array));
        }
      }
    } catch { /* best-effort */ }

    // Per-aspect recall union: for any multi-aspect query, retrieve bounded hits per side.
    if (plan.needsCoverage && plan.aspects.length >= 2 && active.length > 0) {
      const seenIds = new Set(candidates.map((c) => c.memory.id));
      const candidateMap = new Map(candidates.map((c) => [c.memory.id, c]));
      const perSide = isLargePool ? 4 : 6;
      const maxAdded = isLargePool ? 12 : 16;
      const aspectQueries = plan.aspects.map((a) => a.raw || a.terms.join(" ")).filter((q) => q.length >= 2);
      const aspectVectors = aspectQueries.length > 0
      ? (this.embedding.embedQueries ? await this.embedding.embedQueries(aspectQueries) : await this.embedTexts(aspectQueries))
      : [];
      let added = 0;
      for (let ai = 0; ai < aspectQueries.length && added < maxAdded; ai++) {
        const aspectQ = aspectQueries[ai] as string;
        const aspectVec = toVector(aspectVectors[ai] as number[] | Float64Array);
        const aspectRanking = rankMemories(aspectQ, active, request.hybrid ?? "auto", { query: aspectVec, byMemory });
        let sideAdded = 0;
        for (const r of aspectRanking.ordered.slice(0, perSide)) {
          if (r.bm25 <= 0 && r.vector < 0.25) continue;
          const existing = candidateMap.get(r.memory.id);
          if (existing) {
            existing.score = round(Math.max(existing.score, r.score * 0.92), 4);
            continue;
          }
          if (seenIds.has(r.memory.id)) continue;
          seenIds.add(r.memory.id);
          const item = { memory: r.memory, score: round(r.score * 0.92, 4), bm25: r.bm25, vector: r.vector, rank: candidates.length + 1 };
          candidates.push(item);
          candidateMap.set(r.memory.id, item);
          added++;
          sideAdded++;
          if (sideAdded >= perSide || added >= maxAdded) break;
        }
      }
    }

    // Multi-route recall guarantees for large distractor pools (>= 60 memories):
    // RRF alone can bury a top pure-semantic match (e.g. synonym-only preference)
    // or a top pure-lexical match beneath 40+ mediocre distractors. Reserve
    // strictly capped top hits from each individual route so no strong signal is
    // starved before packing.
    if (isLargePool && ranking.ordered.length > k) {
      const seenRouteIds = new Set(candidates.map((c) => c.memory.id));
      const topByVector = [...ranking.ordered]
        .filter((r) => r.vector >= 0.35)
        .sort((a, b) => b.vector - a.vector)
        .slice(0, 12);
      const topByBm25 = [...ranking.ordered]
        .filter((r) => r.bm25 > 0)
        .sort((a, b) => b.bm25 - a.bm25)
        .slice(0, 12);
      const candById = new Map(candidates.map((c) => [c.memory.id, c]));
      for (const r of [...topByVector, ...topByBm25]) {
        const existing = candById.get(r.memory.id);
        if (existing) {
          existing.score = round(Math.max(existing.score, r.vector * 0.9), 4);
          continue;
        }
        if (seenRouteIds.has(r.memory.id)) continue;
        seenRouteIds.add(r.memory.id);
        const addedItem = {
          memory: r.memory,
          score: round(Math.max(r.score, r.vector * 0.9), 4),
          bm25: r.bm25,
          vector: r.vector,
          rank: candidates.length + 1,
        };
        candidates.push(addedItem);
        candById.set(r.memory.id, addedItem);
      }
    }

    // Multi-turn chat reply recall: for top-ranked chat turns or questions
    // ending in "?", ensure their immediately following short turn (idx + 1)
    // is present in the candidate pool even if the reply itself has low
    // lexical overlap with the query (e.g. "Plans for summer?" -> "Adoption.").
    if (active.length > 0 && candidates.length > 0) {
      const chatIndex = new Map<string, Memory>();
      for (const m of active) {
        const role = m.metadata?.role;
        if (role !== "user" && role !== "assistant" && role !== "tool") continue;
        const parent = typeof m.metadata?.chunkParent === "string" ? m.metadata.chunkParent : null;
        const idx = typeof m.metadata?.chunkIndex === "number" ? m.metadata.chunkIndex : null;
        if (parent && idx !== null) chatIndex.set(`${parent}|${idx}`, m);
      }
      if (chatIndex.size > 0) {
        const seenCand = new Set(candidates.map((c) => c.memory.id));
        const topSnapshot = [...candidates]
          .sort((a, b) => b.score - a.score || b.bm25 - a.bm25)
          .slice(0, 16);
        let addedReplies = 0;
        for (const c of topSnapshot) {
          if (addedReplies >= 8) break;
          const m = c.memory;
          const parent = typeof m.metadata?.chunkParent === "string" ? m.metadata.chunkParent : null;
          const idx = typeof m.metadata?.chunkIndex === "number" ? m.metadata.chunkIndex : null;
          if (!parent || idx === null) continue;
          const isQuestion = m.content.trim().endsWith("?");
          if (!isQuestion && addedReplies >= 6) continue;
          const next = chatIndex.get(`${parent}|${idx + 1}`);
          if (!next || seenCand.has(next.id) || next.content.length > 400) continue;
          seenCand.add(next.id);
          candidates.push({
            memory: next,
            score: round(Math.max(0.05, c.score * 0.85), 4),
            bm25: 0,
            vector: 0,
            rank: candidates.length + 1,
          });
          addedReplies++;
        }
      }
    }
    // Re-sort candidates and reassign sequential ranks after fusion.
    candidates.sort((a, b) => b.score - a.score || b.bm25 - a.bm25 || a.memory.id.localeCompare(b.memory.id));
    candidates.forEach((c, i) => { c.rank = i + 1; });

    const pinned = active.filter((m) => m.metadata.pin === true);
    // In large distractor pools (>= 60 active memories), letting 20% of the
    // budget go to unrelated last-ingested memories destroys recall. Scope
    // default `recent` to candidates that have actual query relevance while
    // keeping explicit custom sections 100% untouched.
    const recent = request.sections === undefined && isLargePool
      ? candidates
          .filter((c) => c.bm25 > 0 || c.vector >= 0.22)
          .map((c) => c.memory)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 20)
      : [...active].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
    const suppressed = await this.suppressionMap(scope);
    this.packCounter += 1;
    const reqId = requestId(`${now}|${request.query}|${request.budgetTokens}|${this.packCounter}`);
    const useChronological = request.placement === undefined && plan.needsChronology;

    // On large pools with default sections, shift unused `recent` share into `relevant`.
    const effectiveSections = request.sections ?? (
      isLargePool
        ? [
            { name: "pinned", share: 0.05, filter: { pinned: true } },
            { name: "relevant", share: 0.9 },
            { name: "recent", share: 0.05 },
          ]
        : defaultSections()
    );

    let rerankerMeta: { modelId: string; candidatesReranked: number; fallback?: boolean } | undefined;
    if (this.reranker && request.rerank !== false && candidates.length >= 2) {
      const topN = candidates.slice(0, Math.min(this.rerankTopK, candidates.length));
      try {
        const reranked = await this.reranker.rerank(
          request.query,
          topN.map((c) => ({ id: c.memory.id, text: c.memory.content })),
        );
        const blended = blendRerankScores(
          topN.map((c) => ({ id: c.memory.id, score: c.score })),
          reranked,
          this.rerankAlpha,
        );
        for (const c of topN) {
          const ns = blended.get(c.memory.id);
          if (ns !== undefined) c.score = round(ns, 4);
        }
        candidates.sort((a, b) => b.score - a.score || b.bm25 - a.bm25 || a.memory.id.localeCompare(b.memory.id));
        candidates.forEach((c, i) => { c.rank = i + 1; });
        rerankerMeta = { modelId: this.reranker.modelId, candidatesReranked: topN.length };
      } catch {
        rerankerMeta = { modelId: this.reranker.modelId, candidatesReranked: 0, fallback: true };
      }
    }

    const packed = packContext({
      requestId: reqId,
      query: request.query,
      budgetTokens: request.budgetTokens,
      candidates,
      pinned,
      recent,
      sections: effectiveSections,
      placement: request.placement ?? (useChronological ? "relevance" : "sandwich"),
      suppressed,
      retrieval: {
        method: ranking.method,
        pathScores: { bm25: round(ranking.pathScores.bm25, 3), vector: round(ranking.pathScores.vector, 3) },
        hybridRequested: request.hybrid ?? "auto",
        candidatesScanned: active.length,
        candidatesTotal: allActive.length,
        scanCapped,
        adapterCandidates: adapterHits.length,
        ...(subQueries.length > 0 ? { subQueries } : {}),
        ...(decomposerUsed ? { decomposerUsed: true } : {}),
        ...(rerankerMeta ? { reranker: rerankerMeta } : {}),
      },
      costModel: resolveCostModel({ ...this.cost, ...(request.cost ?? {}) }),
      outputTokens: request.outputTokens ?? 500,
      adapter: { enabled: Boolean(this.adapter), hits: adapterHits.length },
      suppressContradictions: request.suppressContradictions ?? true,
      dedupeAtPack: request.collapseDistilledParents ?? false,
      tokenizer: this.tokenizer,
      vectors: byMemory,
      embedding: this.embeddingInfo(),
      chronological: useChronological,
      includeKeyFacts: request.placement === undefined && request.budgetTokens >= 400,
      answerStyle: request.answerStyle,
    });

    await this.db.run("INSERT INTO retrieval_events (id, query_hash, budget_tokens, used_tokens, manifest_json, at) VALUES (?, ?, ?, ?, ?, ?)", reqId, contentHash(request.query), request.budgetTokens, packed.tokens, JSON.stringify(packed.manifest), now);

    const itemSql = `INSERT INTO retrieval_items (retrieval_event_id, memory_id, rank, score, section, included, reason, tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
    for (const item of packed.items) {
      await this.db.run(itemSql, reqId, item.memoryId, item.rank, item.score, item.section, 1, item.reason, item.tokens);
    }
    for (const ex of packed.manifest.excluded) {
      await this.db.run(itemSql, reqId, ex.memoryId, null, null, null, 0, `${ex.reason}: ${ex.detail}`, null);
    }
    await this.append("retrieval", reqId, "retrieval.packed", {
      budget: request.budgetTokens,
      used: packed.tokens,
      method: ranking.method,
      included: packed.items.length,
      excluded: packed.manifest.excluded.length,
    }, now);
    await this.touch(packed.items.map((i) => i.memoryId), now);
    return packed;
  }

  // Contradiction suppression is a read-time decision: both memories stay
  // active in the ledger; the packer just prefers the newer one in context.
  private async suppressionMap(scope?: Scope): Promise<Map<string, { byId: string; reason: string }>> {
    const out = new Map<string, { byId: string; reason: string }>();
    const edges = await this.db.all<{
        from_memory: string;
        to_memory: string;
        reason: string | null;
        from_scope: string;
        from_created: string;
        to_scope: string;
        to_created: string;
      }>(`SELECT e.from_memory, e.to_memory, e.reason,
                f.scope_json AS from_scope, f.created_at AS from_created,
                t.scope_json AS to_scope, t.created_at AS to_created
         FROM memory_edges e
         JOIN memories f ON f.id = e.from_memory AND f.status = 'active'
         JOIN memories t ON t.id = e.to_memory AND t.status = 'active'
         WHERE e.relation = 'contradicts'`);
    for (const edge of edges) {
      const fromScope = fromJson<Scope>(edge.from_scope, {});
      const toScope = fromJson<Scope>(edge.to_scope, {});
      if (!scopeMatches(fromScope, scope) || !scopeMatches(toScope, scope)) continue;
      const fromNewer = Date.parse(edge.from_created) >= Date.parse(edge.to_created);
      const newerId = fromNewer ? edge.from_memory : edge.to_memory;
      const olderId = fromNewer ? edge.to_memory : edge.from_memory;
      out.set(olderId, { byId: newerId, reason: edge.reason ?? "heuristic contradiction" });
    }
    return out;
  }

  // --------------------------------------------------------------- lifecycle

  /**
   * Provenance for one memory: current state, versions, contradiction edges,
   * past retrievals, reviews and ledger events.
   */
  async inspect(id: string): Promise<InspectReport> {
    const memory = await this.getMemoryOrThrow(id);
    const versions = await this.db.all("SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY version ASC, id ASC", id) as { version: number; content: string; content_hash: string; changed_by: string; reason: string; created_at: string }[];
    const edges = await this.db.all("SELECT * FROM memory_edges WHERE from_memory = ? OR to_memory = ? ORDER BY id DESC", id, id) as { from_memory: string; to_memory: string; relation: string; reason: string | null; created_at: string }[];
    const retrievals = await this.db.all(`SELECT ri.*, re.at AS event_at, re.query_hash
         FROM retrieval_items ri JOIN retrieval_events re ON re.id = ri.retrieval_event_id
         WHERE ri.memory_id = ? ORDER BY re.at DESC, ri.rank ASC LIMIT 20`, id) as { retrieval_event_id: string; memory_id: string; rank: number | null; score: number | null; section: string | null; included: number; reason: string | null; tokens: number | null; event_at: string; query_hash: string }[];
    const reviews = await this.db.all("SELECT * FROM reviews WHERE memory_id = ? OR related_id = ? ORDER BY id DESC", id, id) as ReviewRow[];
    const ledger = await this.db.all("SELECT * FROM ledger_events WHERE entity_id = ? ORDER BY id DESC LIMIT 20", id) as { id: number; event: string; actor: string; at: string; payload_json: string }[];
    const retrievalCount = await countByAsync(
      this.db,
      "SELECT COUNT(*) AS n FROM retrieval_items WHERE memory_id = ?",
      id,
    );

    return {
      memory,
      versions: versions.map((v) => ({
        version: v.version,
        content: v.content,
        contentHash: v.content_hash,
        changedBy: v.changed_by,
        reason: v.reason,
        createdAt: v.created_at,
      })),
      edges: edges.map((e) => ({
        relation: e.relation,
        memoryId: e.from_memory === id ? e.to_memory : e.from_memory,
        reason: e.reason,
        createdAt: e.created_at,
      })),
      retrievals: retrievals.map((r) => ({
        eventId: r.retrieval_event_id,
        at: r.event_at,
        queryHash: r.query_hash,
        included: r.included === 1,
        rank: r.rank,
        score: r.score,
        section: r.section,
        reason: r.reason,
      })),
      retrievalCount,
      reviews: reviews.map((r) => this.reviewRow(r)),
      ledger: ledger.map((l) => ({ id: l.id, event: l.event, actor: l.actor, at: l.at, payload: fromJson<unknown>(l.payload_json, {}) })),
    };
  }

  /**
   * List memories (all statuses by default), newest first, optionally filtered
   * by scope or status. For inspectors and admin views; use recall/pack for
   * context assembly.
   */
  async list(filter: { scope?: Scope; status?: MemoryStatus | "all"; limit?: number } = {}): Promise<Memory[]> {
    const limit = Math.max(1, Math.min(1000, Math.floor(filter.limit ?? 200)));
    const status = filter.status ?? "all";
    const { clauses, params } = this.scopeWhere(filter.scope);
    const conditions: string[] = [...clauses];
    const values: (string | number)[] = [...params];
    if (status !== "all") {
      conditions.unshift("status = ?");
      values.unshift(status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await this.db.all(`SELECT * FROM memories ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, ...values, limit) as MemoryRow[];
    return rows.map((r) => this.rowToMemory(r));
  }

  /**
   * Read the append-only ledger in insertion order. Filter to one entity id or
   * to events after a given id (polling).
   */
  async ledger(opts: { limit?: number; entityId?: string; afterId?: number } = {}): Promise<LedgerEventView[]> {
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 100)));
    const afterId = Math.max(0, Math.floor(opts.afterId ?? 0));
    const rows = opts.entityId
      ? await this.db.all<{ id: number; entity: string; entity_id: string; event: string; payload_json: string; actor: string; at: string }>(
          "SELECT * FROM ledger_events WHERE entity_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
          opts.entityId, afterId, limit,
        )
      : await this.db.all<{ id: number; entity: string; entity_id: string; event: string; payload_json: string; actor: string; at: string }>(
          "SELECT * FROM ledger_events WHERE id > ? ORDER BY id ASC LIMIT ?",
          afterId, limit,
        );
    return rows.map((r) => ({
      id: r.id,
      entity: r.entity,
      entityId: r.entity_id,
      event: r.event,
      payload: fromJson<unknown>(r.payload_json, {}),
      actor: r.actor,
      at: r.at,
    }));
  }

  /**
   * Forget a memory. Soft keeps the row for audit; hard replaces the content
   * with a tombstone. Refused under legal hold. The reason is recorded.
   */
  async forget(id: string, opts: ForgetOptions): Promise<void> {
    const now = this.now();
    if (!opts || typeof opts.reason !== "string" || opts.reason.trim().length === 0) {
      throw new LumindError("invalid_request", "forget: a reason is required");
    }
    const memory = await this.getMemoryOrThrow(id);
    if (memory.legalHold || this.policy.legalHold) {
      throw new LumindError("policy_denied", `memory ${id} is under legal hold`, { details: { id } });
    }
    if (memory.status === "forgotten") {
      throw new LumindError("conflict", `memory ${id} is already forgotten`, { details: { id } });
    }
    const mode = opts.mode ?? "soft";
    const cascadedIds: string[] = [];
    await this.db.transaction(async () => {
      const childRows = await this.db.all<{ id: string }>("SELECT id FROM memories WHERE derived_from = ? AND status = 'active'", id);
      const forgetOne = async (targetId: string, reason: string) => {
        if (mode === "hard") {
          await this.db.run(`UPDATE memories SET status = 'forgotten', content = '[forgotten]', metadata_json = '{}',
               source_json = NULL, expired_at = ?, invalid_at = ? WHERE id = ?`, now, now, targetId);
          await this.db.run("DELETE FROM memory_embeddings WHERE memory_id = ?", targetId);
          await this.append("memory", targetId, "memory.forgotten", { reason, mode: "hard" }, now);
        } else {
          await this.db.run("UPDATE memories SET status = 'forgotten', expired_at = ?, invalid_at = ? WHERE id = ?", now, now, targetId);
          await this.append("memory", targetId, "memory.forgotten", { reason, mode: "soft" }, now);
        }
        await this.recordPolicyDecisions(targetId, [{ policy: "forget", decision: "allow", reason: `${mode} forget: ${reason}` }], now);
      };

      await forgetOne(id, opts.reason);
      for (const child of childRows) {
        await forgetOne(child.id, `cascaded from parent ${id}: ${opts.reason}`);
        cascadedIds.push(child.id);
      }
    });
    await this.adapterDelete(id);
    for (const childId of cascadedIds) {
      await this.adapterDelete(childId);
    }
  }

  /** List review items (duplicates, contradictions, stale, PII), newest first. */
  async review(filter: { status?: ReviewStatus; limit?: number } = {}): Promise<ReviewItem[]> {
    const status = filter.status ?? "open";
    const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
    const rows = await this.db.all("SELECT * FROM reviews WHERE status = ? ORDER BY id DESC LIMIT ?", status, limit) as ReviewRow[];
    return rows.map((r) => this.reviewRow(r));
  }

  // Replace one memory's content with its redacted form: bump the version,
  // drop the now-stale embedding, record a version row and a ledger event.
  // Sensitivity returns to "normal" only when no PII spans remain.
  private async redactMemoryContent(
    target: Memory,
    redactedText: string,
    matches: PiiMatch[],
    reason: string,
    changedBy: string,
    at: string,
  ): Promise<Memory> {
    const newHash = contentHash(redactedText);
    const sensitivity = scanPii(redactedText).length > 0 ? target.sensitivity : "normal";
    await this.db.run("UPDATE memories SET content = ?, content_hash = ?, version = version + 1, sensitivity = ? WHERE id = ?", redactedText, newHash, sensitivity, target.id);
    // The old vector no longer matches the content; the next read re-embeds.
    await this.db.run("DELETE FROM memory_embeddings WHERE memory_id = ?", target.id);
    const updated = await this.getMemoryOrThrow(target.id);
    await this.insertVersion(updated, changedBy, `redacted ${matches.length} PII span(s)`, at);
    await this.append("memory", target.id, "memory.redacted", { spans: matches.map((m) => m.type), reason }, at);
    return updated;
  }

  /**
   * Resolve a review item: keep both, forget the reviewed memory, supersede it
   * with the related newer memory, or redact PII. The decision is recorded.
   */
  async resolveReview(reviewIdValue: string, action: ReviewAction, opts: { reason?: string } = {}): Promise<Memory> {
    const now = this.now();
    const numeric = Number(reviewIdValue.replace(/^rev_/, ""));
    if (!Number.isInteger(numeric)) throw new LumindError("invalid_request", `invalid review id ${reviewIdValue}`);
    const row = await this.db.get<ReviewRow>("SELECT * FROM reviews WHERE id = ?", numeric);
    if (!row) throw new LumindError("not_found", `review ${reviewIdValue} not found`);
    if (row.status !== "open") throw new LumindError("conflict", `review ${reviewIdValue} is already resolved`);
    const review = this.reviewRow(row);
    const reason = opts.reason ?? `resolved via ${action}`;

    let resolution: string;
    if (action === "keep") {
      resolution = "kept both memories";
    } else if (action === "forget") {
      await this.forget(review.memoryId, { reason });
      resolution = `forgot ${review.memoryId}`;
    } else if (action === "supersede") {
      const target = await this.getMemoryOrThrow(review.memoryId);
      if (target.status !== "active") throw new LumindError("conflict", `memory ${target.id} is not active`);
      await this.db.run("UPDATE memories SET status = 'superseded', invalid_at = ? WHERE id = ?", now, target.id);
      await this.append("memory", target.id, "memory.superseded", { by: review.relatedId, reason }, now);
      await this.recordPolicyDecisions(target.id, [{ policy: "review", decision: "allow", reason: `superseded via ${reviewIdValue}: ${reason}` }], now);
      resolution = `superseded by ${review.relatedId}`;
    } else if (action === "redact") {
      const target = await this.getMemoryOrThrow(review.memoryId);
      const redacted = redactPii(target.content);
      this.redactMemoryContent(target, redacted.text, redacted.matches, reason, "review", now);
      resolution = `redacted ${redacted.matches.length} span(s)`;
    } else {
      throw new LumindError("invalid_request", `unknown review action ${String(action)}`);
    }

    await this.db.run("UPDATE reviews SET status = 'resolved', resolved_at = ?, resolution = ? WHERE id = ?", now, resolution, numeric);
    await this.append("review", reviewIdValue, "review.resolved", { action, reason, resolution }, now);

    if (action === "forget") return await this.getMemoryOrThrow(review.relatedId ?? review.memoryId);
    return await this.getMemoryOrThrow(review.memoryId);
  }

  // Retention simulation is read-only: it never deletes. FINDINGS E1 says
  // utility beats decay, so the default policy is utility, with FIFO offered
  // as the comparison baseline.
  /**
   * Read-only what-if: apply a capacity limit with utility or FIFO ranking and
   * report what would be kept or forgotten. Never deletes anything.
   */
  private async retentionItems(scope?: Scope) {
    const { clauses, params } = this.scopeWhere(scope);
    const where = ["status = 'active'", ...clauses].join(" AND ");
    const rows = await this.db.all<MemoryRow>(`SELECT * FROM memories WHERE ${where}`, ...params);
    return rows.map((row) => {
      const m = this.rowToMemory(row);
      return {
        id: m.id,
        content: m.content,
        createdAt: m.createdAt,
        lastUsedAt: m.lastUsedAt,
        useCount: m.useCount,
        importance: m.importance,
        quality: m.scores.quality,
        pinned: m.metadata.pin === true,
      };
    });
  }

  async simulateRetention(opts: RetentionOptions): Promise<SimulationReport> {
    if (!Number.isFinite(opts.capacity) || opts.capacity < 0) {
      throw new LumindError("invalid_request", "simulateRetention: capacity must be >= 0");
    }
    return simulateRetention(await this.retentionItems(opts.scope), {
      capacity: Math.floor(opts.capacity),
      now: this.now(),
      policy: opts.policy ?? "utility",
      halfLifeDays: opts.halfLifeDays,
      tokenizer: this.tokenizer,
    });
  }

  /**
   * Apply a retention capacity. Dry-run (the default) is exactly the
   * simulation plus legal-hold accounting, and writes nothing. A real run
   * forgets the simulated losers via forget() semantics (soft keeps the row
   * for audit, hard tombstones it), then appends one aggregate ledger event.
   * If any candidate is under legal hold the whole run refuses with
   * `policy_denied` before forgetting anything - held memories are never
   * silently skipped past.
   */
  async enforceRetention(opts: EnforceRetentionOptions): Promise<EnforceRetentionReport> {
    if (!opts || !Number.isFinite(opts.capacity) || opts.capacity < 0) {
      throw new LumindError("invalid_request", "enforceRetention: capacity must be >= 0");
    }
    const dryRun = opts.dryRun ?? true;
    const mode = opts.mode ?? "soft";
    if (mode !== "soft" && mode !== "hard") {
      throw new LumindError("invalid_request", `enforceRetention: unknown mode ${String(mode)}`);
    }
    const simulation = await this.simulateRetention(opts);
    const held = new Set<string>();
    for (const candidate of simulation.wouldForget) {
      const memory = await this.getMemory(candidate.id);
      if (memory?.legalHold || this.policy.legalHold) held.add(candidate.id);
    }
    const skippedLegalHold = [...held];
    const base: EnforceRetentionReport = {
      dryRun,
      mode,
      capacity: simulation.capacity,
      policy: simulation.policy,
      candidates: simulation.candidates,
      wouldForget: simulation.wouldForget,
      forgotten: [],
      skippedLegalHold,
      tokensFreed: simulation.tokensFreed,
    };
    if (dryRun) return base;
    if (skippedLegalHold.length > 0) {
      throw new LumindError(
        "policy_denied",
        `enforceRetention refused: ${skippedLegalHold.length} candidate(s) under legal hold (${skippedLegalHold.join(", ")})`,
        { details: { skippedLegalHold, capacity: simulation.capacity, policy: simulation.policy } },
      );
    }
    const reason = opts.reason ?? `retention enforcement (${simulation.policy}, capacity ${simulation.capacity})`;
    const forgotten: string[] = [];
    for (const candidate of simulation.wouldForget) {
      await this.forget(candidate.id, { reason, mode });
      forgotten.push(candidate.id);
    }
    await this.append(
      "retention",
      `policy:${simulation.policy}`,
      "retention.enforced",
      {
        capacity: simulation.capacity,
        policy: simulation.policy,
        mode,
        forgotten,
        tokensFreed: simulation.tokensFreed,
        reason,
        scope: opts.scope ?? null,
      },
      this.now(),
    );
    return { ...base, forgotten };
  }

  // ---------------------------------------------------------- promised surface

  /** Fetch one memory by id (any status). Throws not_found when missing. */
  async get(id: string): Promise<Memory> {
    if (typeof id !== "string" || id.length === 0) {
      throw new LumindError("invalid_request", "get: id must be a non-empty string");
    }
    return await this.getMemoryOrThrow(id);
  }

  /** The version chain of one memory, oldest first. Throws not_found when missing. */
  async history(id: string): Promise<MemoryVersion[]> {
    await this.getMemoryOrThrow(id);
    const rows = await this.db.all("SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY version ASC, id ASC", id) as { version: number; content: string; content_hash: string; changed_by: string; reason: string; created_at: string }[];
    return rows.map((v) => ({
      version: v.version,
      content: v.content,
      contentHash: v.content_hash,
      changedBy: v.changed_by,
      reason: v.reason,
      createdAt: v.created_at,
    }));
  }

  /**
   * Redact PII spans from one memory's content (optionally only the given
   * span types, e.g. ["email", "phone"]). The change is versioned and
   * ledgered; a no-op when nothing matches. Returns the updated memory.
   */
  async redact(id: string, fields?: string[], opts: { reason?: string } = {}): Promise<Memory> {
    if (typeof id !== "string" || id.length === 0) {
      throw new LumindError("invalid_request", "redact: id must be a non-empty string");
    }
    if (fields !== undefined && (!Array.isArray(fields) || fields.some((f) => typeof f !== "string" || f.length === 0))) {
      throw new LumindError("invalid_request", "redact: fields must be an array of non-empty strings");
    }
    const target = await this.getMemoryOrThrow(id);
    if (target.status === "forgotten") {
      throw new LumindError("conflict", `memory ${id} is forgotten and has no content to redact`, { details: { id } });
    }
    const wanted = fields?.map((f) => f.toLowerCase());
    const matches = scanPii(target.content).filter((m) => !wanted || wanted.includes(m.type.toLowerCase()));
    if (matches.length === 0) return target;
    let redactedText = "";
    let cursor = 0;
    for (const m of matches) {
      redactedText += target.content.slice(cursor, m.start) + `[redacted:${m.type}]`;
      cursor = m.end;
    }
    redactedText += target.content.slice(cursor);
    const reason = opts.reason ?? "redact() requested";
    const updated = await this.db.transaction(async () =>
      this.redactMemoryContent(target, redactedText, matches, reason, "sdk", this.now()),
    );
    await this.adapterWrite(updated);
    return updated;
  }

  /**
   * Health snapshot for a scope (or everything): totals by status, open
   * duplicate/contradiction review counts, memories still flagged sensitive,
   * and a score defined as the mean quality score of the scoped memories
   * (1 when there are none).
   */
  async health(scope?: Scope): Promise<HealthReport> {
    const rows = await this.db.all<MemoryRow>("SELECT * FROM memories");
    const memories = rows.map((r) => this.rowToMemory(r)).filter((m) => scopeMatches(m.scope, scope));
    const byStatus: Record<string, number> = {};
    for (const m of memories) byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
    const scopedIds = new Set(memories.map((m) => m.id));
    const openReviews = await this.db.all<ReviewRow>("SELECT * FROM reviews WHERE status = 'open'");
    const countOpen = (kind: string) =>
      openReviews.filter((r) => r.kind === kind && scopedIds.has(r.memory_id)).length;
    const total = memories.length;
    const score = total === 0 ? 1 : round(memories.reduce((sum, m) => sum + m.scores.quality, 0) / total, 3);
    const embedding = this.embeddingInfo();
    const warnings: string[] = [];
    if (embedding.fallback) {
      warnings.push(
        `Hash embedding fallback is active (${embedding.modelId}). Semantic retrieval quality is limited. Run \`pnpm model:fetch\` and use embedding: "auto" or "local" for the local ONNX embedder.`,
      );
    }
    return {
      total,
      byStatus,
      duplicates: countOpen("duplicate"),
      contradictions: countOpen("contradiction"),
      pii: memories.filter((m) => m.sensitivity === "pii").length,
      score,
      embedding,
      warnings,
    };
  }

  /** Read a stored pack manifest by request id (from retrieval_events). */
  async getManifest(requestId: string): Promise<Manifest | null> {
    if (!requestId) throw new LumindError("invalid_request", "getManifest: requestId is required");
    const row = await this.db.get("SELECT manifest_json FROM retrieval_events WHERE id = ?", requestId) as { manifest_json: string } | undefined;
    if (!row) return null;
    return fromJson<Manifest | null>(row.manifest_json, null);
  }

  /** List stored pack manifests, newest first. Each entry includes the manifest. */
  async listManifests(opts: { limit?: number } = {}): Promise<{ requestId: string; at: string; query: string; budget: number; used: number; costUsd: number; manifest: Manifest }[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    const rows = await this.db.all("SELECT id, at, manifest_json FROM retrieval_events ORDER BY at DESC, id DESC LIMIT ?", limit) as { id: string; at: string; manifest_json: string }[];
    const out: { requestId: string; at: string; query: string; budget: number; used: number; costUsd: number; manifest: Manifest }[] = [];
    for (const row of rows) {
      const manifest = fromJson<Manifest | null>(row.manifest_json, null);
      if (!manifest) continue;
      out.push({
        requestId: row.id,
        at: row.at,
        query: manifest.query,
        budget: manifest.budget,
        used: manifest.used,
        costUsd: manifest.cost.totalUsd,
        manifest,
      });
    }
    return out;
  }

  /**
   * Audit bundle for a scope (or the whole store): health, memories, open
   * reviews, recent pack manifests, and a ledger tail. A single JSON-serializable
   * object you can hand to security/review or diff over time.
   */
  async auditBundle(opts: { scope?: Scope; limitManifests?: number; limitLedger?: number } = {}): Promise<{
    exportedAt: string;
    scope: Scope | null;
    health: HealthReport;
    memories: Memory[];
    reviews: ReviewItem[];
    manifests: { requestId: string; at: string; query: string; budget: number; used: number; costUsd: number; manifest: Manifest }[];
    ledger: LedgerEventView[];
  }> {
    const scope = opts.scope;
    const [memories, reviews, manifests, ledger] = await Promise.all([
      this.list({ scope, status: "all", limit: 5000 }),
      await this.review({ status: "open", limit: 500 }),
      this.listManifests({ limit: opts.limitManifests ?? 50 }),
      await this.ledger({ limit: opts.limitLedger ?? 500 }),
    ]);
    return {
      exportedAt: this.now(),
      scope: scope ?? null,
      health: await this.health(scope),
      memories,
      reviews,
      manifests,
      ledger,
    };
  }

  private async allMemories(scope?: Scope): Promise<Memory[]> {
    const { clauses, params } = this.scopeWhere(scope);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.all<MemoryRow>(`SELECT * FROM memories ${where} ORDER BY created_at ASC, id ASC`, ...params);
    return rows.map((r) => this.rowToMemory(r)).filter((m) => scopeMatches(m.scope, scope));
  }

  private requireAdapter(action: string): Adapter {
    if (!this.adapter) throw new LumindError("invalid_request", `${action}: no adapter configured`);
    return this.adapter;
  }

  /**
   * Compare the configured adapter projection against the SQLite ledger (source
   * of truth). Reports missing/mismatched/extra entries. Read-only.
   */
  async verifyProjection(opts: { scope?: Scope } = {}): Promise<VerifyProjectionReport> {
    const adapter = this.requireAdapter("verifyProjection");
    const source = await this.allMemories(opts.scope);
    const sourceById = new Map(source.map((m) => [m.id, m]));
    const missingInAdapter: string[] = [];
    const forgottenInAdapter: string[] = [];
    const mismatched: ProjectionDrift[] = [];

    for (const memory of source) {
      const projected = await adapter.get(memory.id);
      if (memory.status === "forgotten") {
        if (projected) {
          forgottenInAdapter.push(memory.id);
          mismatched.push({ id: memory.id, reason: "forgotten_in_adapter", expectedStatus: memory.status, actualStatus: projected.status });
        }
        continue;
      }
      if (!projected) {
        missingInAdapter.push(memory.id);
        mismatched.push({ id: memory.id, reason: "missing_in_adapter", expectedStatus: memory.status });
        continue;
      }
      if (projected.status !== memory.status || projected.contentHash !== memory.contentHash) {
        mismatched.push({
          id: memory.id,
          reason: projected.status !== memory.status ? "status_mismatch" : "content_mismatch",
          expectedStatus: memory.status,
          actualStatus: projected.status,
        });
      }
    }

    const missingInLedger: string[] = [];
    let adapterMemories = 0;
    for await (const projected of adapter.export()) {
      adapterMemories += 1;
      if (opts.scope && !scopeMatches(projected.scope, opts.scope)) continue;
      const sourceMemory = sourceById.get(projected.id);
      if (!sourceMemory) {
        missingInLedger.push(projected.id);
        mismatched.push({ id: projected.id, reason: "missing_in_ledger", actualStatus: projected.status });
      } else if (sourceMemory.status === "forgotten") {
        // already counted above; avoid double count when export includes it
        if (!forgottenInAdapter.includes(projected.id)) {
          forgottenInAdapter.push(projected.id);
          mismatched.push({ id: projected.id, reason: "forgotten_in_adapter", expectedStatus: "forgotten", actualStatus: projected.status });
        }
      }
    }

    return {
      ok: mismatched.length === 0,
      scope: opts.scope ?? null,
      sourceMemories: source.filter((m) => m.status !== "forgotten").length,
      adapterMemories,
      missingInAdapter,
      forgottenInAdapter,
      missingInLedger,
      mismatched,
    };
  }

  /**
   * Rebuild the configured adapter projection from the SQLite ledger (source of
   * truth). Non-forgotten memories are written to the adapter; forgotten ones
   * are deleted. With prune=true, adapter entries in scope that are missing
   * from the ledger are also deleted. Dry-run reports without mutating.
   */
  async reindexAdapter(opts: { scope?: Scope; dryRun?: boolean; prune?: boolean } = {}): Promise<ReindexReport> {
    const adapter = this.requireAdapter("reindexAdapter");
    const dryRun = opts.dryRun ?? false;
    const prune = opts.prune ?? true;
    const source = await this.allMemories(opts.scope);
    const keep = new Set<string>();
    let scanned = 0;
    let written = 0;
    let deleted = 0;
    let skipped = 0;
    const errors: { id: string; op: "write" | "delete"; message: string }[] = [];

    for (const memory of source) {
      scanned += 1;
      if (memory.status === "forgotten") {
        try {
          const existing = await adapter.get(memory.id);
          if (existing) {
            if (!dryRun) await adapter.delete(memory.id);
            deleted += 1;
          } else {
            skipped += 1;
          }
        } catch (err) {
          errors.push({ id: memory.id, op: "delete", message: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      keep.add(memory.id);
      try {
        if (!dryRun) await adapter.write(memory);
        written += 1;
      } catch (err) {
        errors.push({ id: memory.id, op: "write", message: err instanceof Error ? err.message : String(err) });
      }
    }

    if (prune) {
      for await (const projected of adapter.export()) {
        if (opts.scope && !scopeMatches(projected.scope, opts.scope)) continue;
        if (keep.has(projected.id)) continue;
        // In-scope but not a kept source memory (missing from ledger or forgotten).
        const sourceMemory = source.find((m) => m.id === projected.id);
        if (sourceMemory && sourceMemory.status !== "forgotten") continue;
        try {
          if (!dryRun) await adapter.delete(projected.id);
          deleted += 1;
        } catch (err) {
          errors.push({ id: projected.id, op: "delete", message: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    const report: ReindexReport = { dryRun, scope: opts.scope ?? null, scanned, written, deleted, skipped, errors };
    if (!dryRun) {
      await this.append("projection", this.adapter ? "adapter" : "none", "projection.reindexed", {
        ...report,
        scope: opts.scope ?? null,
      }, this.now());
    }
    return report;
  }

  /**
   * Stream the whole ledger as JSONL: one JSON-encoded ledger event per
   * yielded string, in insertion order. Data is never locked in - this is
   * the exit path. (Named export() like the adapters; here it yields ledger
   * events, not memories.)
   */
  async *export(opts: ExportOptions = {}): AsyncGenerator<string> {
    if (opts.format !== undefined && opts.format !== "jsonl") {
      throw new LumindError("invalid_request", `export: unsupported format ${String(opts.format)} (only "jsonl")`);
    }
    const batch = 500;
    let afterId = 0;
    for (;;) {
      const rows = await this.db.all("SELECT * FROM ledger_events WHERE id > ? ORDER BY id ASC LIMIT ?", afterId, batch) as { id: number; entity: string; entity_id: string; event: string; payload_json: string; actor: string; at: string }[];
      if (rows.length === 0) return;
      for (const r of rows) {
        afterId = r.id;
        yield JSON.stringify({
          id: r.id,
          entity: r.entity,
          entityId: r.entity_id,
          event: r.event,
          payload: fromJson<unknown>(r.payload_json, {}),
          actor: r.actor,
          at: r.at,
        });
      }
      if (rows.length < batch) return;
    }
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}

/** Create a Lumind client.
 * - `{ dbPath }` -> local embedded SQLite (sync, no network)
 * - `{ postgres }` -> direct Postgres/pgvector connection (lazy-connect)
 * - `{ url, apiKey }` -> hosted Lumind SaaS (HTTP)
 */
export function createLumind(options: SqliteLumindOptions): LumindClient;
export function createLumind(options: PostgresLumindOptions): LumindClient;
export function createLumind(options: HostedLumindOptions): RemoteLumindClient;
export function createLumind(options: CreateLumindOptions): LumindClient | RemoteLumindClient;
export function createLumind(options: CreateLumindOptions): LumindClient | RemoteLumindClient {
  if ("url" in options && "apiKey" in options) {
    return new RemoteLumindClient({ url: options.url, apiKey: options.apiKey, fetchFn: options.fetchFn, headers: options.headers });
  }
  if ("postgres" in options) {
    const pg = options.postgres;
    const connectionString = typeof pg === "string" ? pg : pg.connectionString;
    const pool = typeof pg === "object" && pg !== null ? (pg as any).pool : undefined;
    const db = new PgLedgerDb({ connectionString, pool, tenantId: options.tenantId, projectId: options.projectId });
    return new LumindClient({ ...(options as any), dbPath: ":memory:", _db: db });
  }
  return new LumindClient(options as SqliteLumindOptions);
}
