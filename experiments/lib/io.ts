// Save an experiment result as pretty JSON under saas/lumind/results/.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function saveResult(name: string, data: unknown): string {
  const dir = join(import.meta.dirname, "..", "..", "results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return file;
}
