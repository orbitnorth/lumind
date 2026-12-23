// One-time model fetch for the local ONNX embedding provider.
//
//   pnpm model:fetch
//
// Downloads Xenova/all-MiniLM-L6-v2 into <repo>/data/models (or
// LUMIND_MODEL_CACHE) so every later run is fully offline: the runtime sets
// allowRemoteModels = false and reads only the local cache.
import { fileURLToPath } from "node:url";
import { pipeline, env } from "@huggingface/transformers";

env.cacheDir = process.env.LUMIND_MODEL_CACHE ?? fileURLToPath(new URL("../data/models", import.meta.url));
env.allowLocalModels = true;
env.allowRemoteModels = true;

const extractor = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
const out = await extractor(["warm the cache"], { pooling: "mean", normalize: true });
console.log(`model cached in ${env.cacheDir} (dims ${out.dims[out.dims.length - 1]})`);
