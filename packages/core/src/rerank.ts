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

type LoadedCrossEncoder = {
  tokenizer: (
    texts: string[],
    opts: { text_pair: string[]; padding: boolean; truncation: boolean; max_length?: number },
  ) => Record<string, unknown>;
  model: (inputs: Record<string, unknown>) => Promise<{ logits: { data: Float32Array | number[] } }>;
};

const ONNX_RERANK_CACHE = new Map<string, Promise<LoadedCrossEncoder>>();

/**
 * Local offline ONNX cross-encoder reranker (default: Xenova/ms-marco-MiniLM-L-6-v2).
 * Reads raw sequence-classification logits directly (NOT text-classification
 * softmax, which collapses single-logit MS-MARCO outputs to 1.0).
 */
export class LocalOnnxReranker implements Reranker {
  readonly kind = "local-onnx" as const;
  readonly modelId: string;
  private readonly opts: LocalRerankerOptions;

  constructor(opts: LocalRerankerOptions = {}) {
    this.opts = opts;
    this.modelId = opts.modelId ?? LOCAL_RERANKER_MODEL_ID;
  }

  private load(): Promise<LoadedCrossEncoder> {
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
        const tokenizer = await transformers.AutoTokenizer.from_pretrained(this.modelId);
        const model = await transformers.AutoModelForSequenceClassification.from_pretrained(this.modelId, { dtype });
        return { tokenizer, model } as unknown as LoadedCrossEncoder;
      })();
      ONNX_RERANK_CACHE.set(key, pending);
    }
    return pending;
  }

  async rerank(query: string, candidates: RerankCandidate[]): Promise<RerankResult[]> {
    if (candidates.length === 0) return [];
    const maxChars = this.opts.maxCandidateChars ?? 600;
    const { tokenizer, model } = await this.load();
    const out: RerankResult[] = [];
    // Process in small batches to keep ONNX memory and padding bounded.
    const batchSize = 16;
    for (let start = 0; start < candidates.length; start += batchSize) {
      const slice = candidates.slice(start, start + batchSize);
      const queries = slice.map(() => query);
      const passages = slice.map((c) => (c.text.length > maxChars ? c.text.slice(0, maxChars) : c.text));
      const inputs = tokenizer(queries, { text_pair: passages, padding: true, truncation: true, max_length: 512 });
      const { logits } = await model(inputs);
      const data = logits.data;
      const stride = slice.length > 0 ? Math.max(1, Math.floor(data.length / slice.length)) : 1;
      for (let i = 0; i < slice.length; i++) {
        // For 1-logit MS-MARCO models stride === 1; for 2-class models take class-1 logit.
        const raw = Number(data[i * stride + (stride > 1 ? 1 : 0)]);
        out.push({ id: slice[i]!.id, score: Number.isFinite(raw) ? raw : 0 });
      }
    }
    return out;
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
