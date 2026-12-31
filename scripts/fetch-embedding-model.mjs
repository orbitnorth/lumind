// One-time model fetch for the local ONNX embedding/reranker providers.
//
//   pnpm model:fetch
//   node scripts/fetch-embedding-model.mjs --model Xenova/bge-base-en-v1.5
//   node scripts/fetch-embedding-model.mjs --reranker
//
// Downloads model files into <repo>/data/models (or LUMIND_MODEL_CACHE) so every
// later run is fully offline: the runtime sets allowRemoteModels = false and
// reads only the local cache. This script is the ONLY place remote downloads
// are allowed; reranker warm-up mirrors the runtime raw-logits load path
// (AutoTokenizer + AutoModelForSequenceClassification), not the
// text-classification softmax pipeline (which collapses 1-logit MS-MARCO
// outputs to 1.0).
import { fileURLToPath } from "node:url";
import { pipeline, AutoTokenizer, AutoModelForSequenceClassification, env } from "@huggingface/transformers";

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const reranker = argv.includes("--reranker");
const modelId = flag("--model") ?? (reranker ? "Xenova/ms-marco-MiniLM-L-6-v2" : "Xenova/all-MiniLM-L6-v2");
const task = flag("--task") ?? (reranker ? "text-classification" : "feature-extraction");
const dtype = flag("--dtype") ?? "q8";

env.cacheDir = process.env.LUMIND_MODEL_CACHE ?? fileURLToPath(new URL("../data/models", import.meta.url));
env.allowLocalModels = true;
env.allowRemoteModels = true;

if (task === "feature-extraction") {
  const extractor = await pipeline("feature-extraction", modelId, { dtype });
  const out = await extractor(["warm the cache"], { pooling: "mean", normalize: true });
  console.log(`model cached in ${env.cacheDir} (dims ${out.dims[out.dims.length - 1]})`);
} else {
  const tokenizer = await AutoTokenizer.from_pretrained(modelId);
  const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype });
  const query = "capital of France";
  const passages = ["Paris is the capital of France", "I like eating apples"];
  const inputs = tokenizer(passages.map(() => query), { text_pair: passages, padding: true, truncation: true, max_length: 512 });
  const { logits } = await model(inputs);
  const data = logits.data;
  const stride = Math.max(1, Math.floor(data.length / passages.length));
  const scores = passages.map((_, i) => Number(data[i * stride + (stride > 1 ? 1 : 0)]));
  console.log(`model cached in ${env.cacheDir} (task=${task}, relevant logit=${scores[0]}, irrelevant logit=${scores[1]})`);
  if (!(scores[0] > scores[1])) {
    console.error("reranker warm-up FAILED: relevant passage must outscore irrelevant passage");
    process.exit(1);
  }
}
