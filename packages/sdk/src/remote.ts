import { LumindError } from "../../core/src/errors.ts";
import type {
  EnforceRetentionOptions,
  EnforceRetentionReport,
  ForgetOptions,
  HealthReport,
  InspectReport,
  LedgerEventView,
  Manifest,
  Memory,
  PackRequest,
  PackedContext,
  RecallHit,
  RecallRequest,
  RememberInput,
  RememberOptions,
  RememberResult,
  RetentionOptions,
  ReviewAction,
  ReviewItem,
  SimulationReport,
} from "../../core/src/index.ts";

export type RemoteLumindOptions = {
  /** Base URL of the Lumind hosted service, e.g. "https://lumind.si" or "http://127.0.0.1:3003" */
  url: string;
  /** API key from the Lumind dashboard (lm_live_...) */
  apiKey: string;
  /** Optional fetch implementation (defaults to global fetch). */
  fetchFn?: typeof fetch;
  /** Optional default headers. */
  headers?: Record<string, string>;
};

type Json = Record<string, unknown>;

/**
 * Hosted/SaaS Lumind client. Same core operations as the local SDK, but backed
 * by the Lumind hosted API (Postgres + control plane) instead of a local SQLite file.
 *
 * Usage:
 *   const memory = createLumind({ url: "https://lumind.si", apiKey: process.env.LUMIND_API_KEY! });
 *   await memory.remember({ content: "..." });
 *   const packed = await memory.pack({ query: "...", budgetTokens: 800 });
 */
export class RemoteLumindClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly extraHeaders: Record<string, string>;

  constructor(opts: RemoteLumindOptions) {
    this.baseUrl = opts.url.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.fetchFn = opts.fetchFn ?? fetch.bind(globalThis);
    this.extraHeaders = opts.headers ?? {};
  }

  private async request<T>(method: string, path: string, body?: unknown, query?: Record<string, string | undefined>): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
    const res = await this.fetchFn(url.toString(), {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        ...this.extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Json) : {};
    if (!res.ok) {
      const err = (json.error ?? {}) as Json;
      throw new LumindError(
        (typeof err.code === "string" ? err.code : "internal") as any,
        typeof err.message === "string" ? err.message : `Lumind API ${res.status}`,
        { details: { ...(err as object), httpStatus: res.status } },
      );
    }
    return json as T;
  }

  async remember(input: RememberInput, _opts?: RememberOptions): Promise<RememberResult> {
    const r = await this.request<Json>("POST", "/v1/memories", {
      content: input.content,
      kind: input.kind,
      scope: input.scope,
      source: input.source,
      validAt: input.validAt,
      invalidAt: input.invalidAt,
      importance: input.importance,
      metadata: input.metadata,
      legalHold: input.legalHold,
    });
    // Hosted API returns the core remember result shape.
    return r as unknown as RememberResult;
  }

  async recall(request: RecallRequest): Promise<RecallHit[]> {
    const q: Record<string, string | undefined> = {
      q: request.query,
      k: request.k !== undefined ? String(request.k) : undefined,
    };
    if (request.scope) q.scope = JSON.stringify(request.scope);
    const r = await this.request<{ memories?: Memory[]; items?: RecallHit[] }>("GET", "/v1/memories", undefined, q);
    if (Array.isArray(r.items)) return r.items;
    // fallback: map memories list to hits
    const memories = Array.isArray(r.memories) ? r.memories : [];
    return memories.map((m, i) => ({ memory: m, score: 1 - i * 0.01, paths: { bm25: 0, vector: 0 }, reason: "hosted recall" }));
  }

  async pack(request: PackRequest): Promise<PackedContext> {
    return this.request<PackedContext>("POST", "/v1/pack", {
      query: request.query,
      budgetTokens: request.budgetTokens,
      scope: request.scope,
      sections: request.sections,
      placement: request.placement,
      suppressContradictions: request.suppressContradictions,
      hybrid: request.hybrid,
      k: request.k,
      answerStyle: request.answerStyle,
      decompose: request.decompose,
      rerank: request.rerank,
      collapseDistilledParents: request.collapseDistilledParents,
    });
  }

  async inspect(id: string): Promise<InspectReport> {
    return this.request<InspectReport>("GET", `/v1/memories/${encodeURIComponent(id)}`);
  }

  async forget(id: string, opts: ForgetOptions): Promise<void> {
    await this.request("DELETE", `/v1/memories/${encodeURIComponent(id)}`, { reason: opts.reason, mode: opts.mode });
  }

  async list(opts: { scope?: any; status?: "active" | "forgotten" | "all"; limit?: number } = {}): Promise<Memory[]> {
    const r = await this.request<{ memories?: Memory[] }>("GET", "/v1/memories", undefined, {
      status: opts.status,
      limit: opts.limit !== undefined ? String(opts.limit) : undefined,
      scope: opts.scope ? JSON.stringify(opts.scope) : undefined,
    });
    return Array.isArray(r.memories) ? r.memories : [];
  }

  async reviews(opts: { status?: "open" | "resolved"; limit?: number } = {}): Promise<ReviewItem[]> {
    const r = await this.request<{ reviews?: ReviewItem[] }>("GET", "/v1/reviews", undefined, {
      status: opts.status,
      limit: opts.limit !== undefined ? String(opts.limit) : undefined,
    });
    return Array.isArray(r.reviews) ? r.reviews : [];
  }

  async resolveReview(reviewId: string, action: ReviewAction, note?: string): Promise<ReviewItem> {
    const r = await this.request<{ review?: ReviewItem }>("POST", `/v1/reviews/${encodeURIComponent(reviewId)}/resolve`, { action, note });
    return (r.review ?? r) as ReviewItem;
  }

  async ledger(opts: { limit?: number; entityId?: string; afterId?: number } = {}): Promise<LedgerEventView[]> {
    const r = await this.request<{ events?: LedgerEventView[] }>("GET", "/v1/ledger", undefined, {
      limit: opts.limit !== undefined ? String(opts.limit) : undefined,
      entityId: opts.entityId,
      afterId: opts.afterId !== undefined ? String(opts.afterId) : undefined,
    });
    return Array.isArray(r.events) ? r.events : [];
  }

  async manifest(requestId: string): Promise<Manifest | null> {
    try {
      const r = await this.request<{ manifest?: Manifest }>("GET", `/v1/manifests/${encodeURIComponent(requestId)}`);
      return (r.manifest ?? (r as unknown as Manifest)) ?? null;
    } catch (err) {
      if (err instanceof LumindError && err.code === "not_found") return null;
      throw err;
    }
  }

  async manifests(opts: { limit?: number } = {}) {
    const r = await this.request<{ manifests?: any[] }>("GET", "/v1/manifests", undefined, {
      limit: opts.limit !== undefined ? String(opts.limit) : undefined,
    });
    return Array.isArray(r.manifests) ? r.manifests : [];
  }

  async diffManifests(aRequestId: string, bRequestId: string) {
    return this.request("POST", "/v1/manifests/diff", { a: aRequestId, b: bRequestId });
  }

  async health(): Promise<HealthReport> {
    const r = await this.request<{ health?: HealthReport }>("GET", "/v1/health");
    return (r.health ?? r) as unknown as HealthReport;
  }

  async auditBundle() {
    return this.request("GET", "/v1/audit");
  }

  async simulateRetention(_opts: RetentionOptions): Promise<SimulationReport> {
    throw new LumindError("adapter_capability_missing", "simulateRetention is not available in hosted mode; use the dashboard or local SDK");
  }
  async enforceRetention(_opts: EnforceRetentionOptions): Promise<EnforceRetentionReport> {
    throw new LumindError("adapter_capability_missing", "enforceRetention is not available in hosted mode; use the dashboard or local SDK");
  }

  close(): void { /* no-op for remote client */ }
}

export function createRemoteLumind(options: RemoteLumindOptions): RemoteLumindClient {
  return new RemoteLumindClient(options);
}

