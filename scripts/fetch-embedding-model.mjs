// One-time model fetch for the local ONNX embedding/reranker providers.
//
//   pnpm model:fetch
//   node scripts/fetch-embedding-model.mjs --model Xenova/bge-base-en-v1.5
//   node scripts/fetch-embedding-model.mjs --reranker
//
// Downloads model files into <repo>/data/models (or LUMIND_MODEL_CACHE) so every
// later run is fully offline: the runtime sets allowRemoteModels = false and
// reads only the local cache.
import { fileURLToPath } from "node:url";
import { pipeline, env } from "@huggingface/transformers";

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

const pipe = await pipeline(task, modelId, { dtype });
if (task === "feature-extraction") {
  const out = await pipe(["warm the cache"], { pooling: "mean", normalize: true });
  console.log(`model cached in ${env.cacheDir} (dims ${out.dims[out.dims.length - 1]})`);
} else {
  const out = await pipe([{ text: "capital of France", text_pair: "Paris is the capital of France" }], { top_k: 1 });
  const item = Array.isArray(out?.[0]) ? out[0][0] : out?.[0];
  console.log(`model cached in ${env.cacheDir} (task=${task}, sample score=${item?.score ?? "n/a"})`);
}
