import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectResolvedDateAnchors,
  createLumind,
  parseDistilledFacts,
} from "../packages/sdk/src/index.ts";

function tempDb(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lumind-"));
  return join(dir, name);
}

test("distill: parseDistilledFacts parses fenced JSON and validates fields", () => {
  const raw = "```json\n" + JSON.stringify([
    { content: "Alice bought a bike light for $40 on 2023-05-02.", subject: "Alice", predicate: "bought", object: "bike light", eventDate: "2023-05-02", confidence: 0.9 },
    { content: "bad", confidence: 0.9 },
    { content: "Alice bought a bike light for $40 on 2023-05-02.", confidence: 0.9 },
    { content: "Low confidence fact that should be dropped.", confidence: 0.1 },
    { content: "Missing date is ok.", confidence: 0.8, eventDate: "not-a-date" },
  ]) + "\n```";
  const facts = parseDistilledFacts(raw, { maxFacts: 10, minConfidence: 0.55 });
  assert.equal(facts.length, 2);
  assert.equal(facts[0]?.eventDate, "2023-05-02");
  assert.equal(facts[1]?.eventDate, undefined);
});

test("distill: remember() with injected memoryDistiller stores linked child facts and ledger event", async () => {
  const db = tempDb("distill.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    memoryDistiller: async (input) => [
      { content: `${input.role ?? "user"} said they bought bike lights for $40.`, subject: "user", predicate: "bought", object: "bike lights", confidence: 0.95 },
      { content: "User replaced the bike chain for $25.", confidence: 0.9 },
    ],
  });
  try {
    const res = await lm.remember({
      content: "I bought bike lights for $40 and replaced my chain for $25.",
      scope: { userId: "u1" },
      metadata: { role: "user", sessionDate: "2023-05-02" },
    });
    assert.equal(res.memory.status, "active");
    assert.equal(res.distilled?.length, 2);
    assert.ok(res.distilled?.every((m) => m.derivedFrom === res.memory.id));
    assert.ok(res.distilled?.every((m) => m.metadata.distilled === true));

    const ledger = await lm.ledger({ entityId: res.memory.id, limit: 50 });
    assert.ok(ledger.some((e) => e.event === "memory.distilled"));

    const recalled = await lm.recall({ query: "bike lights chain cost", scope: { userId: "u1" }, k: 10 });
    assert.ok(recalled.length >= 2);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("distill: throwing distiller fails open and keeps raw memory", async () => {
  const db = tempDb("distill-fail.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    memoryDistiller: async () => { throw new Error("boom"); },
  });
  try {
    const res = await lm.remember({ content: "My favorite editor is Neovim.", scope: { userId: "u1" } });
    assert.equal(res.memory.content, "My favorite editor is Neovim.");
    assert.equal(res.distilled, undefined);
    const ledger = await lm.ledger({ entityId: res.memory.id, limit: 50 });
    assert.ok(ledger.some((e) => e.event === "memory.distill_failed"));
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("distill: forget cascades to distilled children and pack shows fact tag", async () => {
  const db = tempDb("distill-cascade.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    memoryDistiller: async () => [
      { content: "User bought bike lights for $40.", confidence: 0.9, eventDate: "2023-05-02" },
    ],
  });
  try {
    const res = await lm.remember({
      content: "I bought bike lights for $40 yesterday.",
      scope: { userId: "u1" },
      metadata: { role: "user", sessionDate: "2023-05-02" },
    });
    const childId = res.distilled?.[0]?.id;
    assert.ok(childId);

    const packed = await lm.pack({ query: "How much were bike lights?", budgetTokens: 500, scope: { userId: "u1" } });
    assert.ok(packed.context.includes("| fact)"));
    assert.equal((packed.manifest.retrieval.distilledIncluded ?? 0) > 0, true);
    // Default: raw parent is kept alongside its distilled child.
    assert.ok(
      packed.items.some((i) => i.memoryId === res.memory.id),
      "raw parent turn should be kept by default alongside distilled child",
    );
    assert.ok(
      !packed.manifest.excluded.some((e) => e.memoryId === res.memory.id && e.detail.includes("distilled child")),
      "raw parent must not be collapsed by default",
    );

    // Opt-in: collapse the raw parent once the distilled child is packed.
    const collapsed = await lm.pack({ query: "How much were bike lights?", budgetTokens: 500, scope: { userId: "u1" }, collapseDistilledParents: true });
    assert.ok(
      collapsed.manifest.excluded.some((e) => e.memoryId === res.memory.id && e.reason === "duplicate" && e.detail.includes("distilled child")),
      "raw parent turn should be excluded when collapseDistilledParents is set",
    );

    await lm.forget(res.memory.id, { reason: "user request" });
    const recalled = await lm.recall({ query: "bike lights", scope: { userId: "u1" }, k: 10, includeNonActive: true });
    const statuses = recalled.filter((r) => r.memory.id === res.memory.id || r.memory.id === childId).map((r) => r.memory.status);
    assert.ok(statuses.every((s) => s === "forgotten"));
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("observer: observeSession stores linked observation, tags obs in pack, raw turns unchanged", async () => {
  const db = tempDb("observe.db");
  let seenAnchors: { raw: string; date: string }[] = [];
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    sessionObserver: async (input) => {
      seenAnchors = input.resolvedDates ?? [];
      return "- Melanie: runs to de-stress; pottery class (2023-05-07); camps in mountains.";
    },
  });
  try {
    const raw = await lm.remember({
      content: "I ran a charity race the sunday before today and I love pottery class.",
      scope: { userId: "u1" },
      metadata: { role: "user", sessionDate: "2023-05-08" },
    });
    const obs = await lm.observeSession({
      sessionId: "sess-1",
      turns: [{ speaker: "Melanie", role: "user", content: "I ran a charity race the sunday before today and I love pottery class." }],
      referenceDate: "2023-05-08",
      scope: { userId: "u1" },
      sourceMemoryIds: [raw.memory.id],
    });
    assert.ok(obs);
    assert.equal(obs!.metadata.observation, true);
    assert.equal(obs!.metadata.sessionId, "sess-1");
    assert.equal(obs!.kind, "episodic");
    assert.ok(seenAnchors.some((a) => a.date === "2023-05-07"), `expected sunday-before anchor 2023-05-07, got ${JSON.stringify(seenAnchors)}`);

    const after = await lm.get(raw.memory.id);
    assert.equal(after!.content, raw.memory.content);

    const inspected = await lm.inspect(obs!.id);
    assert.ok(inspected.edges.some((e) => e.relation === "summarizes_session" && e.memoryId === raw.memory.id));

    const ledger = await lm.ledger({ entityId: obs!.id, limit: 50 });
    assert.ok(ledger.some((e) => e.event === "memory.observed"));

    const packed = await lm.pack({ query: "What does Melanie do to de-stress?", budgetTokens: 600, scope: { userId: "u1" } });
    assert.ok(packed.context.includes("| obs)"), `expected obs tag:\n${packed.context}`);
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }
});

test("observer: throwing observer fails closed, unconfigured observer throws", async () => {
  const db = tempDb("observe-fail.db");
  const lm = createLumind({
    dbPath: db,
    embedding: "hash",
    sessionObserver: async () => { throw new Error("boom"); },
  });
  try {
    const result = await lm.observeSession({
      sessionId: "sess-fail",
      turns: [{ content: "hello there friend" }],
      referenceDate: "2023-05-08",
      scope: { userId: "u1" },
    });
    assert.equal(result, null);
    const ledger = await lm.ledger({ entityId: "sess-fail", limit: 50 });
    assert.ok(ledger.some((e) => e.event === "memory.observe_failed"));
  } finally {
    await lm.close();
    rmSync(join(db, ".."), { recursive: true, force: true });
  }

  const db2 = tempDb("observe-none.db");
  const lm2 = createLumind({ dbPath: db2, embedding: "hash" });
  try {
    await assert.rejects(
      () => lm2.observeSession({ sessionId: "s", turns: [{ content: "hi there friend" }] }),
      /no sessionObserver/,
    );
  } finally {
    await lm2.close();
    rmSync(join(db2, ".."), { recursive: true, force: true });
  }
});

test("distill: collectResolvedDateAnchors computes exact UTC weekday and weekend dates", () => {
  const anchors = collectResolvedDateAnchors(
    "I ran a charity race the sunday before today and camped last weekend.",
    "1:56 pm on 25 May, 2023",
  );
  assert.ok(anchors.some((a) => a.raw.includes("sunday before") && a.date === "2023-05-21"));
  assert.ok(anchors.some((a) => a.raw === "last weekend" && a.date.includes("2023-05-20")));
});
