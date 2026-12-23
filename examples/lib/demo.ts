// Shared boilerplate for the runnable examples: a temp SQLite file per demo,
// printed section headers, and cleanup. No network, no external services.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type DemoDatabase = {
  dir: string;
  dbPath: string;
  cleanup: () => void;
};

export function demoDatabase(name: string): DemoDatabase {
  const dir = mkdtempSync(join(tmpdir(), `lumind-${name}-`));
  return {
    dir,
    dbPath: join(dir, "memory.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

export function bullets(lines: readonly string[]): void {
  for (const line of lines) console.log(`  ${line}`);
}

// Print the real-vs-fallback configuration this demo is running with, so the
// output never implies a neural embedder when the hash fallback is in use.
export function describeRuntime(lm: {
  embeddingInfo(): { modelId: string; dimensions: number; provider: string };
  tokenizerInfo(): { id: string; exact: boolean };
}): void {
  const embedding = lm.embeddingInfo();
  const tokens = lm.tokenizerInfo();
  console.log(
    `  embedding: ${embedding.provider}:${embedding.modelId} (${embedding.dimensions}d) · tokens: ${tokens.exact ? "exact" : "estimate"} (${tokens.id})`,
  );
}
