// Optional rerankers for second-stage cross-attention scoring over top-N
// fused retrieval candidates. Off by default; zero network calls unless an
// API reranker is explicitly configured.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { defaultModelCacheDir } from "./embeddings.ts";

export type RerankCandidate = {
  id: string;
  text: string;
};

export type RerankResult = {
  id: string;
  /** Higher means more relevant. Caller normalizes across the candidate batch. */
  score: number;
};

export type Reranker = {
  modelId: string;
  kind: "local-onnx" | "api" | "custom";
  rerank(query: string, candidates: RerankCandidate[]): Promise<RerankResult[]>;
};

export type RerankerChoice = Reranker | "auto" | "off" | "local";

export const LOCAL_RERANKER_MODEL_ID = "Xenova/ms-marco-MiniLM-L-6-v2";

export type LocalRerankerOptions = {
  modelId?: string;
  cacheDir?: string;
  allowRemote?: boolean;
  dtype?: "q8" | "fp32" | "fp16";
  /** Truncate candidate text passed to cross-encoder for latency safety. Default 600 chars. */
  maxCandidateChars?: number;
};

export function localRerankerAvailable(opts: LocalRerankerOptions = {}): boolean {
  const modelId = opts.modelId ?? LOCAL_RERANKER_MODEL_ID;
  const root = join(opts.cacheDir ?? defaultModelCacheDir(), ...modelId.split("/"));
  const onnxDir = join(root, "onnx");
  try {
    return existsSync(join(root, "config.json")) && existsSync(onnxDir) && readdirSync(onnxDir).some((f) => f.endsWith(".onnx"));
  } catch {
    return false;
  }
}

type SequenceClassifier = (
  input: { text: string; text_pair: string }[],
  opts?: { top_k?: number | null },
) => Promise<Array<{ label: string; score: number } | Array<{ label: string; score: number }>>>;

const ONNX_RERANK_CACHE = new Map<string, Promise<SequenceClassifier>>();

/**
 * Local offline ONNX cross-encoder reranker (default: Xenova/ms-marco-MiniLM-L-6-v2).
 * Uses text-classification pipeline via @huggingface/transformers so raw
 * relevance scores are computed per (query, passage) pair.
 */
export class LocalOnnxReranker implements Reranker {
  readonly kind = "local-onnx" as const;
  readonly modelId: string;
  private readonly opts: LocalRerankerOptions;

  constructor(opts: LocalRerankerOptions = {}) {
    this.opts = opts;
    this.modelId = opts.modelId ?? LOCAL_RERANKER_MODEL_ID;
  }

  private load(): Promise<SequenceClassifier> {
    const cacheDir = this.opts.cacheDir ?? defaultModelCacheDir();
    const dtype = this.opts.dtype ?? "q8";
    const key = `${cacheDir}|${this.modelId}|${dtype}|${this.opts.allowRemote ? 1 : 0}`;
    let pending = ONNX_RERANK_CACHE.get(key);
    if (!pending) {
      pending = (async () => {
        const transformers = await import("@huggingface/transformers");
        transformers.env.cacheDir = cacheDir;
        transformers.env.allowLocalModels = true;
        transformers.env.allowRemoteModels = this.opts.allowRemote ?? false;
        const pipe = await transformers.pipeline("text-classification", this.modelId, { dtype });
        return pipe as unknown as SequenceClassifier;
      })();
      ONNX_RERANK_CACHE.set(key, pending);
    }
    return pending;
  }

  async rerank(query: string, candidates: RerankCandidate[]): Promise<RerankResult[]> {
    if (candidates.length === 0) return [];
    const maxChars = this.opts.maxCandidateChars ?? 600;
    const classifier = await this.load();
    const pairs = candidates.map((c) => ({
      text: query,
      text_pair: c.text.length > maxChars ? c.text.slice(0, maxChars) : c.text,
    }));
    const raw = await classifier(pairs, { top_k: 1 });
    return candidates.map((c, i) => {
      const entry = raw[i];
      const item = Array.isArray(entry) ? entry[0] : entry;
      const score = typeof item?.score === "number" && Number.isFinite(item.score) ? item.score : 0;
      return { id: c.id, score };
    });
  }
}

export function resolveReranker(choice: RerankerChoice = "off", opts: LocalRerankerOptions = {}): Reranker | null {
  if (!choice || choice === "off") return null;
  if (typeof choice === "object" && typeof choice.rerank === "function") return choice;
  if (choice === "local") return new LocalOnnxReranker(opts);
  // "auto" uses local ONNX reranker only when already cached on disk.
  return localRerankerAvailable(opts) ? new LocalOnnxReranker(opts) : null;
}

/**
 * Min-max normalize reranker scores into [0, 1] and blend with retrieval scores:
 *   final = (1 - alpha) * retrievalScore + alpha * normalizedRerankScore
 * Default alpha = 0.60 preserves exact lexical matches while promoting true
 * cross-attention semantic winners.
 */
export function blendRerankScores(
  candidates: { id: string; score: number }[],
  reranked: RerankResult[],
  alpha = 0.6,
): Map<string, number> {
  const byId = new Map<string, number>();
  if (reranked.length === 0) return byId;
  let min = Infinity;
  let max = -Infinity;
  for (const r of reranked) {
    if (!Number.isFinite(r.score)) continue;
    if (r.score < min) min = r.score;
    if (r.score > max) max = r.score;
  }
  const span = max - min;
  const rerankNorm = new Map<string, number>();
  for (const r of reranked) {
    const norm = span > 1e-9 ? (r.score - min) / span : 0.5;
    rerankNorm.set(r.id, norm);
  }
  const w = Math.max(0, Math.min(1, alpha));
  for (const c of candidates) {
    const rn = rerankNorm.get(c.id);
    if (rn === undefined) continue;
    byId.set(c.id, Math.max(0, Math.min(1, (1 - w) * c.score + w * rn)));
  }
  return byId;
}
