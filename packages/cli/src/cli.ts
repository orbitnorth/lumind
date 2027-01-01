#!/usr/bin/env node
// @lumind/cli - procedural-memory CLI: init, inspect, export, audit.
// Run directly with Node 24+ (type stripping): node packages/cli/src/cli.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLumind, LumindClient } from "../../sdk/src/index.ts";

export interface CliArgs {
  command: "init" | "inspect" | "export" | "audit";
  dbPath: string;
  target?: string;
  outDir?: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const command = argv[0] as CliArgs["command"];
  if (!command || !["init", "inspect", "export", "audit"].includes(command)) {
    throw new Error("usage: lumind <init|inspect|export|audit> [options] [--db <path>] [--out <dir>] [target]");
  }
  let dbPath = "./memory.db";
  let target: string | undefined;
  let outDir: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") dbPath = argv[++i] ?? dbPath;
    else if (a === "--out") outDir = argv[++i] ?? outDir;
    else if (target === undefined) target = a;
  }
  return { command, dbPath, target, outDir };
}

/** init: create/open the ledger DB and print next steps. */
export async function initCli(dbPath: string): Promise<string> {
  const lm = createLumind({ dbPath });
  lm.close();
  return `Lumind initialized: db=${dbPath}\nNext steps: record a memory via the SDK, or run \`lumind inspect <id>\`.`;
}

/** inspect: by memory id -> full InspectReport; otherwise treat target as a query and return recall hits. */
export async function inspectTarget(lm: LumindClient, target: string): Promise<unknown> {
  try {
    return await lm.inspect(target);
  } catch {
    return lm.recall({ query: target, k: 5 });
  }
}

/** export: write ledger.jsonl, memories.json and audit-bundle.json into outDir. */
export async function exportCli(lm: LumindClient, outDir: string): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const bundle = await lm.auditBundle();
  writeFileSync(join(outDir, "audit-bundle.json"), `${JSON.stringify(bundle, null, 2)}\n`);
  const lines: string[] = [];
  for await (const line of lm.export()) lines.push(line);
  writeFileSync(join(outDir, "ledger.jsonl"), lines.length ? `${lines.join("\n")}\n` : "");
  const memories = await lm.list({ limit: 1000 });
  writeFileSync(join(outDir, "memories.json"), `${JSON.stringify(memories, null, 2)}\n`);
}

/** audit: health + open reviews + projection status (when an adapter is configured). */
export async function auditCli(lm: LumindClient): Promise<{
  health: Awaited<ReturnType<LumindClient["health"]>>;
  openReviews: Awaited<ReturnType<LumindClient["review"]>>;
  projection: unknown;
}> {
  const health = await lm.health();
  const openReviews = await lm.review({ status: "open", limit: 200 });
  let projection: unknown = null;
  try {
    projection = await lm.verifyProjection();
  } catch (err) {
    projection = { error: err instanceof Error ? err.message : String(err) };
  }
  return { health, openReviews, projection };
}

export async function main(argv: string[]): Promise<void> {
  if (argv.length === 0) {
    throw new Error("usage: lumind <init|inspect|export|audit> [options] [--db <path>] [--out <dir>] [target]");
  }
  const args = parseArgs(argv);
  switch (args.command) {
    case "init": {
      const msg = await initCli(args.dbPath);
      console.log(msg);
      break;
    }
    case "inspect": {
      if (!args.target) throw new Error("inspect requires <id|query>");
      const lm = createLumind({ dbPath: args.dbPath });
      try {
        const report = await inspectTarget(lm, args.target);
        console.log(JSON.stringify(report, null, 2));
      } finally {
        lm.close();
      }
      break;
    }
    case "export": {
      const dir = args.outDir ?? "./lumind-export";
      const lm = createLumind({ dbPath: args.dbPath });
      try {
        await exportCli(lm, dir);
        console.log(`exported to ${dir}`);
      } finally {
        lm.close();
      }
      break;
    }
    case "audit": {
      const lm = createLumind({ dbPath: args.dbPath });
      try {
        console.log(JSON.stringify(await auditCli(lm), null, 2));
      } finally {
        lm.close();
      }
      break;
    }
  }
}

// Run as a script when executed directly.
import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
