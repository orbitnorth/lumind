import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLumind } from "../packages/sdk/src/index.ts";
import { parseArgs, inspectTarget, exportCli, auditCli } from "../packages/cli/src/cli.ts";

test("cli: parseArgs handles commands and flags", () => {
  const args = parseArgs(["inspect", "mem_1", "--db", "./x.db"]);
  assert.equal(args.command, "inspect");
  assert.equal(args.dbPath, "./x.db");
  assert.equal(args.target, "mem_1");
});

test("cli: inspectTarget by id returns the inspect report", async () => {
  const lm = createLumind({ dbPath: ":memory:" });
  const r = await lm.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const report = (await inspectTarget(lm, r.memory.id)) as { memory: { id: string; content: string } };
  assert.equal(report.memory.id, r.memory.id);
  assert.equal(report.memory.content, "Customer prefers invoices by email.");
  await lm.close();
});

test("cli: inspectTarget with a query returns recall hits", async () => {
  const lm = createLumind({ dbPath: ":memory:" });
  await lm.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const hits = (await inspectTarget(lm, "invoices")) as Array<{ memory: { content: string } }>;
  assert.ok(hits.length >= 1);
  assert.ok(hits.some((h) => h.memory.content.includes("invoices")));
  await lm.close();
});

test("cli: exportCli writes ledger.jsonl, memories.json and audit-bundle.json", async () => {
  const lm = createLumind({ dbPath: ":memory:" });
  await lm.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const outDir = mkdtempSync(join(tmpdir(), "lumind-cli-"));
  await exportCli(lm, outDir);
  const bundle = JSON.parse(readFileSync(join(outDir, "audit-bundle.json"), "utf8"));
  assert.ok(bundle.health);
  assert.ok(Array.isArray(bundle.memories));
  const ledger = readFileSync(join(outDir, "ledger.jsonl"), "utf8").trim();
  assert.ok(ledger.length > 0);
  const memories = JSON.parse(readFileSync(join(outDir, "memories.json"), "utf8"));
  assert.equal(memories.length, 1);
  await lm.close();
});

test("cli: auditCli returns health, openReviews and projection", async () => {
  const lm = createLumind({ dbPath: ":memory:" });
  await lm.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const audit = await auditCli(lm);
  assert.equal(audit.health.total, 1);
  assert.ok(Array.isArray(audit.openReviews));
  assert.ok(audit.projection && typeof (audit.projection as { error?: string }).error === "string");
  await lm.close();
});
