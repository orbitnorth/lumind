import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLumind } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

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

test("core-2: scoped reads push down to SQL and use the scope index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-pushdown-"));
  const dbPath = join(dir, "memory.db");
  try {
    const lm = createLumind({ dbPath, clock: fixedClock().now });
    await lm.remember({ content: "Invoice preferences for user one.", scope: { userId: "u1" } });
    await lm.remember({ content: "Invoice preferences for user two.", scope: { userId: "u2" } });

    const hits = await lm.recall({ query: "invoice preferences", scope: { userId: "u1" }, k: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.memory.scope.userId, "u1");
    await lm.close();

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    const plan = raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM memories
         WHERE status = 'active' AND scope_user_id = ? AND (expired_at IS NULL OR expired_at > ?)`,
      )
      .all("u1", "2026-01-01T00:00:00.000Z") as { detail: string }[];
    await raw.close();
    assert.ok(
      plan.some((r) => r.detail.includes("idx_memories_scope_user")),
      `expected the scope index in the query plan, got: ${plan.map((r) => r.detail).join(" | ")}`,
    );
  } finally {
    cleanupDir(dir);
  }
});

test("core-2: list() returns exactly up to limit under scope filtering", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  for (let i = 0; i < 15; i++) await lm.remember({ content: `User one fact ${i}.`, scope: { userId: "u1" } });
  // 50 newer rows in another scope would have starved the old limit*4 scan.
  for (let i = 0; i < 50; i++) await lm.remember({ content: `User two fact ${i}.`, scope: { userId: "u2" } });

  const page = await lm.list({ scope: { userId: "u1" }, limit: 10 });
  assert.equal(page.length, 10);
  assert.ok(page.every((m) => m.scope.userId === "u1"));

  const all = await lm.list({ scope: { userId: "u1" }, limit: 100 });
  assert.equal(all.length, 15);
  await lm.close();
});

test("core-2: normalized scope columns are backfilled by migration v2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumind-backfill-"));
  const dbPath = join(dir, "memory.db");
  try {
    const v2 = createLumind({ dbPath, clock: fixedClock().now });
    const stored = await v2.remember({ content: "Backfill me.", scope: { userId: "u9", agentId: "ops" } });
    await v2.close();

    // Roll the file back to a v1 database with unpopulated normalized columns.
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA user_version = 1");
    raw.prepare("UPDATE memories SET scope_user_id = NULL, scope_agent_id = NULL").run();
    await raw.close();

    const v3 = createLumind({ dbPath, clock: fixedClock().now });
    assert.equal((await v3.get(stored.memory.id)).content, "Backfill me.");
    await v3.close();

    const check = new DatabaseSync(dbPath, { readOnly: true });
    const row = check
      .prepare("SELECT scope_user_id, scope_agent_id FROM memories WHERE id = ?")
      .get(stored.memory.id) as { scope_user_id: string; scope_agent_id: string };
    await check.close();
    assert.equal(row.scope_user_id, "u9");
    assert.equal(row.scope_agent_id, "ops");
  } finally {
    cleanupDir(dir);
  }
});

test("core-2: peer cap is configurable and reported instead of silent", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now, limits: { peerCandidates: 1 } });
  const first = await lm.remember({ content: "Timeout is thirty seconds for the worker.", scope: { agentId: "ops" } });
  assert.equal(first.peersCompared, 0);
  assert.equal(first.peerCapHit, false);

  const second = await lm.remember({ content: "Timeout is five seconds for the worker.", scope: { agentId: "ops" } });
  assert.equal(second.peersCompared, 1);
  assert.equal(second.peerCapHit, false);

  const third = await lm.remember({ content: "Timeout is nine seconds for the worker.", scope: { agentId: "ops" } });
  assert.equal(third.peersCompared, 1);
  assert.equal(third.peerCapHit, true);
  await lm.close();

  assert.throws(() => createLumind({ dbPath: ":memory:", limits: { peerCandidates: 0 } }), /peerCandidates/);
});
