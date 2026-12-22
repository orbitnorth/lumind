// Metric helpers shared by the retrieval, dedupe and packing experiments.

export function precisionAtK(retrieved: readonly number[], relevant: ReadonlySet<number>, k: number): number {
  const top = retrieved.slice(0, k);
  if (top.length === 0) return 0;
  return top.filter((id) => relevant.has(id)).length / top.length;
}

export function recallAtK(retrieved: readonly number[], relevant: ReadonlySet<number>, k: number): number {
  if (relevant.size === 0) return 0;
  const top = retrieved.slice(0, k);
  return top.filter((id) => relevant.has(id)).length / relevant.size;
}

export function prf(tp: number, fp: number, fn: number): { precision: number; recall: number; f1: number } {
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1 };
}

// Share of top-k pairs that are near-identical under a cosine threshold.
export function duplicateRateAtK(
  ids: readonly number[],
  vectors: ReadonlyMap<number, Float64Array>,
  k: number,
  threshold = 0.95,
): number {
  const top = ids.slice(0, k);
  let pairs = 0;
  let dup = 0;
  for (let i = 0; i < top.length; i++) {
    for (let j = i + 1; j < top.length; j++) {
      const a = vectors.get(top[i] as number);
      const b = vectors.get(top[j] as number);
      if (!a || !b) continue;
      pairs++;
      let d = 0;
      for (let x = 0; x < a.length; x++) d += (a[x] as number) * (b[x] as number);
      if (d > threshold) dup++;
    }
  }
  return pairs === 0 ? 0 : dup / pairs;
}
