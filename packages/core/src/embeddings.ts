// Embedding providers.
//
// The default provider is a real local ONNX sentence embedder
// (Xenova/all-MiniLM-L6-v2 through @huggingface/transformers). It runs fully
// offline: the model files are read from a local cache directory and remote
// downloads are disabled at runtime. When the model cache is absent (a fresh
// checkout without `pnpm model:fetch`), the factory falls back to the old
// hashed n-gram embedding, which is clearly labelled as a stand-in.
//
// An OpenAI-compatible API provider is available as an explicit opt-in for
// callers who want a hosted embedder. Nothing in this file makes a network
// call unless that provider is selected and used.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cosine, hashString, tokenize } from "./text.ts";

export type EmbeddingProviderKind = "local-onnx" | "hash" | "api";

/** A pluggable embedder. Vectors are L2-normalized so cosine is a dot product. */
export type EmbeddingProvider = {
  /** Stable model id, stored next to every embedding so stale vectors are detectable. */
  modelId: string;
  dimensions: number;
  kind: EmbeddingProviderKind;
  /** Embed a batch of texts, one vector per text, in order. */
  embed(texts: string[]): Promise<number[][]>;
  /** Optional asymmetric query embedder (e.g. adds BGE retrieval instruction prefix). */
  embedQueries?(queries: string[]): Promise<number[][]>;
};

export type LocalModelSpec = {
  modelId: string;
  dimensions: number;
  /** Optional prefix applied ONLY when embedding search queries (not documents). */
  queryPrefix?: string;
  /** Approximate q8 download size for CLI hints. */
  approxMb: number;
};

export const KNOWN_LOCAL_MODELS: Record<string, LocalModelSpec> = {
  "Xenova/all-MiniLM-L6-v2": { modelId: "Xenova/all-MiniLM-L6-v2", dimensions: 384, approxMb: 23 },
  "Xenova/bge-small-en-v1.5": {
    modelId: "Xenova/bge-small-en-v1.5",
    dimensions: 384,
    queryPrefix: "Represent this sentence for searching relevant passages: ",
    approxMb: 34,
  },
  "Xenova/bge-base-en-v1.5": {
    modelId: "Xenova/bge-base-en-v1.5",
    dimensions: 768,
    queryPrefix: "Represent this sentence for searching relevant passages: ",
    approxMb: 110,
  },
};

export const LOCAL_EMBEDDING_MODEL_ID = "Xenova/all-MiniLM-L6-v2";
export const LOCAL_EMBEDDING_DIMS = 384;
export const HASH_EMBEDDING_MODEL_ID = "hash-ngram-384";
export const HASH_EMBEDDING_DIMS = 384;

// ------------------------------------------------------------------ hash

// Improved hashed fallback: word unigrams, word bigrams and char 4-grams with
// signed hashing (collisions cancel instead of always adding) and sublinear TF.
// Still a bag-of-features stand-in: it matches wording, not meaning.
export function hashEmbed(text: string, dims = HASH_EMBEDDING_DIMS): Float64Array {
  const toks = tokenize(text);
  const features: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    features.push(`w:${toks[i]}`);
    if (i + 1 < toks.length) features.push(`b:${toks[i]} ${toks[i + 1]}`);
    const padded = `#${toks[i]}#`;
    for (let j = 0; j + 4 <= padded.length; j++) features.push(`c:${padded.slice(j, j + 4)}`);
  }
  const counts = new Map<string, number>();
  for (const f of features) counts.set(f, (counts.get(f) ?? 0) + 1);
  const v = new Float64Array(dims);
  for (const [f, c] of counts) {
    const h = hashString(f);
    const idx = h % dims;
    const sign = (h >>> 31) === 0 ? 1 : -1;
    v[idx] = (v[idx] as number) + sign * (1 + Math.log(c));
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dims; i++) v[i] = (v[i] as number) / norm;
  return v;
}

export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly kind = "hash" as const;
  readonly modelId: string;
  readonly dimensions: number;

  constructor(opts: { modelId?: string; dimensions?: number } = {}) {
    this.dimensions = opts.dimensions ?? HASH_EMBEDDING_DIMS;
    this.modelId = opts.modelId ?? HASH_EMBEDDING_MODEL_ID;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => Array.from(hashEmbed(t, this.dimensions)));
  }
}

// ------------------------------------------------------------- local ONNX

export type LocalEmbeddingOptions = {
  modelId?: string;
  dimensions?: number;
  /** Where model files are cached. Default: <repo>/data/models (or LUMIND_MODEL_CACHE). */
  cacheDir?: string;
  /** Allow huggingface.co downloads at runtime. Off by default (fully offline). */
  allowRemote?: boolean;
  /** ONNX weight dtype. q8 keeps the cached model ~23 MB. */
  dtype?: "q8" | "fp32" | "fp16";
};

export function defaultModelCacheDir(): string {
  if (process.env.LUMIND_MODEL_CACHE) return process.env.LUMIND_MODEL_CACHE;
  // In the repo, keep using <repo>/data/models. When installed from npm the
  // package sits in node_modules, so fall back to the project's own data dir.
  const repoRelative = fileURLToPath(new URL("../../../data/models", import.meta.url));
  if (existsSync(repoRelative)) return repoRelative;
  return join(process.cwd(), "data", "models");
}

/** True when the ONNX model files are already cached on disk. */
export function localModelAvailable(opts: LocalEmbeddingOptions = {}): boolean {
  const modelId = opts.modelId ?? LOCAL_EMBEDDING_MODEL_ID;
  const root = join(opts.cacheDir ?? defaultModelCacheDir(), ...modelId.split("/"));
  const onnxDir = join(root, "onnx");
  try {
    return existsSync(join(root, "config.json")) && existsSync(onnxDir) && readdirSync(onnxDir).some((f) => f.endsWith(".onnx"));
  } catch {
    return false;
  }
}

type FeatureExtractor = (
  texts: string[],
  opts: { pooling: "mean"; normalize: boolean },
) => Promise<{ dims: number[]; data: Float32Array }>;

// Share loaded ONNX pipelines across clients in the same process so creating
// multiple Lumind instances (multi-tenant or eval loops) never reloads the
// model weights from disk.
const ONNX_PIPELINE_CACHE = new Map<string, Promise<FeatureExtractor>>();

export class LocalOnnxEmbeddingProvider implements EmbeddingProvider {
  readonly kind = "local-onnx" as const;
  readonly modelId: string;
  readonly dimensions: number;
  private readonly opts: LocalEmbeddingOptions;

  constructor(opts: LocalEmbeddingOptions = {}) {
    this.opts = opts;
    this.modelId = opts.modelId ?? LOCAL_EMBEDDING_MODEL_ID;
    const spec = KNOWN_LOCAL_MODELS[this.modelId];
    this.dimensions = opts.dimensions ?? spec?.dimensions ?? LOCAL_EMBEDDING_DIMS;
  }

  private load(): Promise<FeatureExtractor> {
    const cacheDir = this.opts.cacheDir ?? defaultModelCacheDir();
    const dtype = this.opts.dtype ?? "q8";
    const key = `${cacheDir}|${this.modelId}|${dtype}|${this.opts.allowRemote ? 1 : 0}`;
    let pending = ONNX_PIPELINE_CACHE.get(key);
    if (!pending) {
      pending = (async () => {
        const transformers = await import("@huggingface/transformers");
        const env = transformers.env;
        env.cacheDir = cacheDir;
        env.allowLocalModels = true;
        env.allowRemoteModels = this.opts.allowRemote ?? false;
        const pipe = await transformers.pipeline("feature-extraction", this.modelId, { dtype });
        return pipe as unknown as FeatureExtractor;
      })();
      ONNX_PIPELINE_CACHE.set(key, pending);
    }
    return pending;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const extractor = await this.load();
    const out: number[][] = [];
    // Chunk the batch: ONNX memory scales with batch size.
    const chunk = 32;
    for (let start = 0; start < texts.length; start += chunk) {
      const batch = texts.slice(start, start + chunk);
      const result = await extractor(batch, { pooling: "mean", normalize: true });
      const dims = result.dims[result.dims.length - 1] as number;
      for (let i = 0; i < batch.length; i++) {
        out.push(Array.from(result.data.slice(i * dims, (i + 1) * dims), (x) => Number(x)));
      }
    }
    return out;
  }

  async embedQueries(queries: string[]): Promise<number[][]> {
    const prefix = KNOWN_LOCAL_MODELS[this.modelId]?.queryPrefix;
    if (!prefix) return this.embed(queries);
    return this.embed(queries.map((q) => `${prefix}${q}`));
  }
}

// -------------------------------------------------------------------- API

export type ApiEmbeddingOptions = {
  /** OpenAI-compatible embeddings endpoint, e.g. https://api.openai.com/v1/embeddings. */
  endpoint: string;
  modelId: string;
  dimensions: number;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
};

// Opt-in hosted embedder. This is the only provider that uses the network, and
// it is never selected by default. It is a thin OpenAI-compatible client, not a
// tested integration with any specific vendor.
export class ApiEmbeddingProvider implements EmbeddingProvider {
  readonly kind = "api" as const;
  readonly modelId: string;
  readonly dimensions: number;
  private readonly opts: ApiEmbeddingOptions;

  constructor(opts: ApiEmbeddingOptions) {
    if (!opts.endpoint) throw new Error("ApiEmbeddingProvider: endpoint is required");
    this.opts = opts;
    this.modelId = opts.modelId;
    this.dimensions = opts.dimensions;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const controller = new AbortController();
    const timer = this.opts.timeoutMs === undefined ? null : setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const res = await fetch(this.opts.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
          ...(this.opts.headers ?? {}),
        },
        body: JSON.stringify({ input: texts, model: this.modelId }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`embedding API ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const body = (await res.json()) as { data?: { embedding: number[] }[] };
      if (!Array.isArray(body.data) || body.data.length !== texts.length) {
        throw new Error("embedding API returned an unexpected payload");
      }
      return body.data.map((d) => d.embedding);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------- factory

export type EmbeddingChoice = EmbeddingProvider | "auto" | "hash" | "local";

export type ResolveEmbeddingOptions = LocalEmbeddingOptions & {
  /** Used by "auto" when the local model is not cached. */
  fallback?: HashEmbeddingProvider;
};

/**
 * Resolve an embedding choice:
 * - a provider object is used as-is,
 * - "hash" forces the labelled fallback,
 * - "local" forces the ONNX model (fails loudly if the cache is missing),
 * - "auto" (default) uses the ONNX model when cached, else the hash fallback.
 *
 * When LUMIND_EMBEDDING_MODEL / opts.modelId is set, auto will prefer that model
 * if its cache is present; otherwise it falls back to the default local model
 * (if cached) and then to the hash fallback.
 */
export function resolveEmbeddingProvider(choice: EmbeddingChoice = "auto", opts: ResolveEmbeddingOptions = {}): EmbeddingProvider {
  if (choice && typeof choice === "object" && typeof choice.embed === "function") return choice;
  if (choice === "hash") return opts.fallback ?? new HashEmbeddingProvider();
  const requestedModel = opts.modelId ?? process.env.LUMIND_EMBEDDING_MODEL;
  if (choice === "local") return new LocalOnnxEmbeddingProvider({ ...opts, modelId: requestedModel ?? opts.modelId });
  // auto
  if (requestedModel) {
    if (localModelAvailable({ ...opts, modelId: requestedModel })) return new LocalOnnxEmbeddingProvider({ ...opts, modelId: requestedModel });
    // fall through to default model check
  }
  if (localModelAvailable({ ...opts, modelId: requestedModel ? (opts.modelId ?? LOCAL_EMBEDDING_MODEL_ID) : opts.modelId })) {
    return new LocalOnnxEmbeddingProvider({ ...opts, modelId: requestedModel ? (opts.modelId ?? LOCAL_EMBEDDING_MODEL_ID) : opts.modelId });
  }
  return opts.fallback ?? new HashEmbeddingProvider();
}

export function describeEmbedding(provider: EmbeddingProvider): string {
  return `${provider.kind}:${provider.modelId} (${provider.dimensions}d)`;
}

/** Convert a provider vector to the Float64Array the scorers expect. */
export function toVector(v: number[] | Float64Array): Float64Array {
  return v instanceof Float64Array ? v : Float64Array.from(v);
}

/** Cosine similarity for provider vectors (both are L2-normalized). */
export function vectorSimilarity(a: Float64Array, b: Float64Array): number {
  return cosine(a, b);
}
