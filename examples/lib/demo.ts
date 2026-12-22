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
