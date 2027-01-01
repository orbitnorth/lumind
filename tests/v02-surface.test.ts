import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createLumind, LumindError } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

const evalRunner = fileURLToPath(new URL("../evals/run.ts", import.meta.url));

// Windows can hold WAL/backup files briefly after close; retry briefly
// instead of failing the test in cleanup.
function cleanupDir(dir: string): void {
  for (let i = 0; i < 15; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

test("migrations: a 0.1.0 database (user_version 0) upgrades in place, keeps data, backs up, stays idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-migration-test-"));
  const dbPath = join(dir, "memory.db");
  try {
    const v1 = createLumind({ dbPath, clock: fixedClock().now });
    const stored = await v1.remember({ content: "Migration fixture memory.", scope: { userId: "u1" } });
    await v1.close();

    // Simulate a database written by 0.1.0: tables present, version unstamped,
    // and no migration event (0.1.0 knew nothing of schema versions).
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA user_version = 0");
    raw.prepare("DELETE FROM ledger_events WHERE event = 'schema.migrated'").run();
    await raw.close();

    const v2 = createLumind({ dbPath, clock: fixedClock().now });
    const after = await v2.get(stored.memory.id);
    assert.equal(after.content, "Migration fixture memory.");

    const lines: Record<string, unknown>[] = [];
    for await (const line of v2.export()) lines.push(JSON.parse(line) as Record<string, unknown>);
    const migrations = lines.filter((e) => e.event === "schema.migrated");
    assert.equal(migrations.length, 5, "v1 baseline + v2 scope + v3 facts + v4 episodes/entities + v5 distillation link");
    assert.ok(migrations.some((e) => (e.payload as { name?: string }).name === "baseline-0.1.0-schema"));
    assert.ok(migrations.some((e) => (e.payload as { name?: string; to?: number }).name === "normalized-scope-columns" && (e.payload as { to?: number }).to === 2));
    assert.ok(migrations.some((e) => (e.payload as { name?: string; to?: number }).name === "graph-ready-facts" && (e.payload as { to?: number }).to === 3));
    assert.ok(migrations.some((e) => (e.payload as { name?: string; to?: number }).name === "graph-episodes-entities" && (e.payload as { to?: number }).to === 4));
    assert.ok(migrations.some((e) => (e.payload as { name?: string; to?: number }).name === "distilled-derived-from-link" && (e.payload as { to?: number }).to === 5));

    await v2.close();
    const backups = existsSync(`${dbPath}.pre-v0-schema-v5.bak`);
    assert.equal(backups, true, "a pre-migration backup copy exists next to the database");

    // Reopening a current database applies nothing and writes no new event.
    const v3 = createLumind({ dbPath, clock: fixedClock().now });
    let count = 0;
    for await (const line of v3.export()) {
      if ((JSON.parse(line) as { event: string }).event === "schema.migrated") count++;
    }
    assert.equal(count, 5);
    await v3.close();
  } finally {
    cleanupDir(dir);
  }
});

test("sdk surface: get, history, redact, health and export", async () => {
  const lm = createLumind({
    dbPath: ":memory:",
    clock: fixedClock().now,
    policy: { redaction: { pii: "flag" } },
  });

  const r = await lm.remember({
    content: "Contact jane@acme.example or call +1 415 555 0132 about invoices.",
    scope: { userId: "u1" },
  });

  const fetched = await lm.get(r.memory.id);
  assert.equal(fetched.id, r.memory.id);
  await assert.rejects(
    () => lm.get("mem_missing"),
    (err: unknown) => err instanceof LumindError && err.code === "not_found",
  );

  const history1 = await lm.history(r.memory.id);
  assert.equal(history1.length, 1);
  assert.equal(history1[0]?.reason, "initial write");

  // Selective redact: only the email span goes; the phone stays flagged PII.
  const redacted = await lm.redact(r.memory.id, ["email"]);
  assert.match(redacted.content, /\[redacted:email\]/);
  assert.ok(!redacted.content.includes("jane@acme.example"));
  assert.ok(redacted.content.includes("415 555 0132"));
  assert.equal(redacted.version, 2);
  assert.equal(redacted.sensitivity, "pii");

  const history2 = await lm.history(r.memory.id);
  assert.equal(history2.length, 2);
  assert.match(history2[1]?.reason ?? "", /redacted 1 PII span/);

  // Redact the rest: sensitivity clears. A repeat redact is a no-op.
  const redacted2 = await lm.redact(r.memory.id);
  assert.equal(redacted2.sensitivity, "normal");
  const again = await lm.redact(r.memory.id);
  assert.equal(again.version, redacted2.version);

  const health = await lm.health({ userId: "u1" });
  assert.equal(health.total, 1);
  assert.equal(health.byStatus.active, 1);
  assert.equal(health.pii, 0);
  assert.ok(health.score >= 0 && health.score <= 1);
  assert.equal(health.embedding.provider, "hash");
  assert.equal(health.embedding.fallback, true);
  assert.match(health.embedding.modelId, /hash/i);
  assert.ok(health.warnings.some((w) => /hash embedding fallback is active/i.test(w)));
  assert.equal((await lm.health({ userId: "nobody" })).total, 0);

  // Export streams the whole ledger as JSONL, including the migration stamp.
  const events: Record<string, unknown>[] = [];
  for await (const line of lm.export({ format: "jsonl" })) events.push(JSON.parse(line) as Record<string, unknown>);
  assert.ok(events.some((e) => e.event === "schema.migrated"));
  assert.ok(events.some((e) => e.event === "memory.redacted"));
  const ids = events.map((e) => e.id as number);
  assert.deepEqual([...ids].sort((a, b) => a - b), ids);

  await assert.rejects(
    async () => {
      for await (const _line of lm.export({ format: "yaml" as never })) void _line;
    },
    (err: unknown) => err instanceof LumindError && err.code === "invalid_request",
  );
  await lm.close();
});

test("judge: confirms, clears, fails closed, and respects caps (review-only)", async () => {
  // Confirming judge: candidate kept, sourced to the judge, nothing invalidated.
  let calls = 0;
  const confirming = createLumind({
    dbPath: ":memory:",
    clock: fixedClock().now,
    contradictionJudge: async () => {
      calls++;
      return { contradicts: true, kind: "contradiction", confidence: 0.9, reason: "different invoice channels" };
    },
  });
  await confirming.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const judged = await confirming.remember(
    { content: "Customer prefers invoices by Slack.", scope: { userId: "u1" } },
    { contradiction: "judge" },
  );
  assert.equal(calls, 1);
  assert.equal(judged.contradictions.length, 1);
  assert.equal(judged.contradictions[0]?.source, "judge");
  assert.equal(judged.contradictions[0]?.confidence, 0.9);
  const judgedReview = judged.reviewItems.find((r) => r.kind === "contradiction");
  assert.match(judgedReview?.reason ?? "", /judge/);
  const confirmEvents: Record<string, unknown>[] = [];
  for await (const line of confirming.export()) confirmEvents.push(JSON.parse(line) as Record<string, unknown>);
  assert.ok(confirmEvents.some((e) => e.event === "memory.contradiction_judged"));
  await confirming.close();

  // Clearing judge: rules candidate dropped entirely, no review item.
  const clearing = createLumind({
    dbPath: ":memory:",
    clock: fixedClock().now,
    contradictionJudge: async () => ({ contradicts: false, reason: "compatible preferences" }),
  });
  await clearing.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const cleared = await clearing.remember({ content: "Customer prefers invoices by Slack.", scope: { userId: "u1" } });
  assert.equal(cleared.contradictions.length, 0);
  assert.equal(cleared.reviewItems.filter((r) => r.kind === "contradiction").length, 0);
  await clearing.close();

  // Throwing judge: fail closed - the rules candidate and review survive.
  const failing = createLumind({
    dbPath: ":memory:",
    clock: fixedClock().now,
    contradictionJudge: async () => {
      throw new Error("model unavailable");
    },
  });
  await failing.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const failedClosed = await failing.remember({ content: "Customer prefers invoices by Slack.", scope: { userId: "u1" } });
  assert.equal(failedClosed.contradictions.length, 1);
  assert.equal(failedClosed.contradictions[0]?.source, undefined);
  const failEvents: Record<string, unknown>[] = [];
  for await (const line of failing.export()) failEvents.push(JSON.parse(line) as Record<string, unknown>);
  assert.ok(failEvents.some((e) => e.event === "memory.contradiction_judge_failed"));
  await failing.close();

  // Per-day cap of zero: the judge is never called, rules candidate kept.
  let cappedCalls = 0;
  const capped = createLumind({
    dbPath: ":memory:",
    clock: fixedClock().now,
    judgeLimits: { maxPerDay: 0 },
    contradictionJudge: async () => {
      cappedCalls++;
      return { contradicts: true };
    },
  });
  await capped.remember({ content: "Customer prefers invoices by email.", scope: { userId: "u1" } });
  const cappedResult = await capped.remember({ content: "Customer prefers invoices by Slack.", scope: { userId: "u1" } });
  assert.equal(cappedCalls, 0);
  assert.equal(cappedResult.contradictions.length, 1);
  await capped.close();

  // Requesting the judge with none configured is an explicit error, no write.
  const noJudge = createLumind({ dbPath: ":memory:" });
  await assert.rejects(
    () => noJudge.remember({ content: "Customer prefers invoices by Slack.", scope: { userId: "u1" } }, { contradiction: "judge" }),
    (err: unknown) => err instanceof LumindError && err.code === "invalid_request",
  );
  assert.equal((await noJudge.list({ scope: { userId: "u1" } })).length, 0);
  await noJudge.close();
});

test("eval harness: fixture suite writes a report and per-question files", { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-eval-test-"));
  const out = join(dir, "fixture");
  try {
    const run = spawnSync(process.execPath, [evalRunner, "--suite", "fixture", "--out", out], {
      encoding: "utf8",
      timeout: 55_000,
    });
    assert.equal(run.status, 0, run.stderr);
    const report = readFileSync(join(out, "report.md"), "utf8");
    assert.match(report, /full-context/);
    assert.match(report, /not an LLM/);
    const q1 = JSON.parse(readFileSync(join(out, "answers", "lumind", "q01-invoice-channel.json"), "utf8")) as {
      correct: boolean;
      tokens: number;
      costUsd: unknown;
    };
    assert.equal(typeof q1.correct, "boolean");
    assert.ok(q1.tokens > 0);
    assert.equal(q1.costUsd, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
