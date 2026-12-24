// CORE-2 benchmark: local pack/recall latency at growing ledger sizes.
//
//   pnpm bench                       # 1k / 10k / 100k
//   pnpm bench --sizes 5000,20000
//
// Seeds a throwaway SQLite file directly (bypassing remember(), whose peer
// comparisons are O(cap) per write and not what is being measured), then
// times warm pack() calls with the deterministic hash embedder. This is a
// latency script, not a quality claim: synthetic contents, no accuracy.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLumind } from "../packages/sdk/src/index.ts";

function parseSizes(argv: string[]): number[] {
  const i = argv.indexOf("--sizes");
  if (i < 0) return [1_000, 10_000, 100_000];
  const sizes = (argv[i + 1] ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  return sizes.length > 0 ? sizes : [1_000, 10_000, 100_000];
}

function seed(dbPath: string, count: number): void {
  const lm = createLumind({ dbPath, embedding: "hash" });
  lm.close();
  const db = new DatabaseSync(dbPath);
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const topics = ["deployment", "invoices", "customers", "support", "billing", "onboarding", "retention", "search"];
  const insert = db.prepare(
    `INSERT INTO memories
     (id, scope_key, scope_json, scope_user_id, kind, content, content_hash, source_json,
      valid_at, created_at, status, sensitivity, importance, metadata_json, scores_json,
      version, use_count, legal_hold)
     VALUES (?, 'userId=bench', '{"userId":"bench"}', 'bench', 'semantic', ?, ?, NULL,
      ?, ?, 'active', 'normal', 0.5, '{}', '{}', 1, 0, 0)`,
  );
  db.exec("BEGIN");
  try {
    for (let i = 0; i < count; i++) {
      const topic = topics[i % topics.length];
      const at = new Date(base + i * 1000).toISOString();
      insert.run(`mem_bench_${i}`, `Memory ${i} about ${topic} and project operations`, `hash_${i}`, at, at);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  db.close();
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function main(): Promise<void> {
  const sizes = parseSizes(process.argv.slice(2));
  console.log("| memories | warm pack median (ms) | runs (ms) |");
  console.log("| ---: | ---: | --- |");
  for (const size of sizes) {
    const dir = mkdtempSync(join(tmpdir(), "lumind-bench-"));
    const dbPath = join(dir, "bench.db");
    try {
      const seededAt = performance.now();
      seed(dbPath, size);
      const seedMs = Math.round(performance.now() - seededAt);
      const lm = createLumind({ dbPath, embedding: "hash" });
      try {
        // First pack embeds every active memory into the projection (cold).
        await lm.pack({ query: "deployment invoices", scope: { userId: "bench" }, budgetTokens: 400 });
        const runs: number[] = [];
        for (let r = 0; r < 3; r++) {
          const started = performance.now();
          await lm.pack({ query: "deployment invoices", scope: { userId: "bench" }, budgetTokens: 400 });
          runs.push(Math.round((performance.now() - started) * 10) / 10);
        }
        console.log(`| ${size} | ${median(runs)} | ${runs.join(", ")} (seeded in ${seedMs}ms, hash embedder) |`);
      } finally {
        lm.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

main().catch((err: unknown) => {
  console.error(`bench failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
