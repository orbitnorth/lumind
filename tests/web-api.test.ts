import test from "node:test";
import assert from "node:assert/strict";
import { createLumind } from "../packages/sdk/src/index.ts";
import { handleApi, parseScopeText } from "../apps/inspector/api.ts";
import { AGENTS } from "../apps/inspector/agents.ts";
import { fixedClock } from "./helpers.ts";

test("web api: list, pack, detail, forget and ledger go through the SDK", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now });
  const now = clock.now;
  const scope = { userId: "usr_1" };
  const written = await lm.remember({ content: "Customer prefers invoices by email.", scope, source: { kind: "chat" } });
  await lm.remember({ content: "Customer is on the Enterprise plan.", scope, metadata: { pin: true } });

  // list
  const listed = await handleApi(lm, { method: "GET", path: "/api/memories", query: new URLSearchParams("scope=userId=usr_1"), now });
  assert.equal(listed.status, 200);
  const listBody = listed.json as { memories: { id: string; validity: string }[]; count: number };
  assert.equal(listBody.count, 2);
  assert.ok(listBody.memories.every((m) => m.validity === "active"));

  // pack
  const packed = await handleApi(lm, { method: "POST", path: "/api/pack", body: { query: "invoice delivery", budgetTokens: 200 }, now });
  assert.equal(packed.status, 200);
  const packBody = packed.json as { context: string; tokens: number; manifest: { budget: number; used: number; items: unknown[] } };
  assert.ok(packBody.tokens <= 200);
  assert.equal(packBody.manifest.used, packBody.tokens);
  assert.ok(packBody.context.includes("invoices"));

  // detail (the pack above should have recorded a retrieval for the email memory)
  const detail = await handleApi(lm, { method: "GET", path: `/api/memories/${written.memory.id}`, now });
  assert.equal(detail.status, 200);
  assert.equal((detail.json as { retrievalCount: number }).retrievalCount, 1);

  // forget
  const forgot = await handleApi(lm, {
    method: "POST",
    path: `/api/memories/${written.memory.id}/forget`,
    body: { reason: "customer request" },
    now,
  });
  assert.equal(forgot.status, 200);
  assert.equal((forgot.json as { memory: { status: string } }).memory.status, "forgotten");

  const after = await handleApi(lm, { method: "GET", path: "/api/memories", query: new URLSearchParams("scope=userId=usr_1"), now });
  const afterBody = after.json as { memories: { id: string; validity: string }[] };
  assert.equal(afterBody.memories.find((m) => m.id === written.memory.id)?.validity, "forgotten");

  // ledger
  const ledger = await handleApi(lm, { method: "GET", path: "/api/ledger", query: new URLSearchParams("limit=50"), now });
  const events = (ledger.json as { events: { event: string }[] }).events;
  assert.ok(events.some((e) => e.event === "memory.forgotten"));
  assert.ok(events.some((e) => e.event === "retrieval.packed"));

  // error mapping
  const missing = await handleApi(lm, { method: "GET", path: "/api/memories/mem_nope", now });
  assert.equal(missing.status, 404);
  const badPack = await handleApi(lm, { method: "POST", path: "/api/pack", body: {}, now });
  assert.equal(badPack.status, 400);
  const noRoute = await handleApi(lm, { method: "GET", path: "/api/nope", now });
  assert.equal(noRoute.status, 404);
  await lm.close();
});

test("web api: parseScopeText accepts only known scope keys", () => {
  assert.deepEqual(parseScopeText("userId=u1, orgId=acme"), { userId: "u1", orgId: "acme" });
  assert.deepEqual(parseScopeText("nonsense=1"), undefined);
  assert.deepEqual(parseScopeText(""), undefined);
});

test("web api: scenario endpoint returns real steps and a pack", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const result = await handleApi(lm, { method: "POST", path: "/api/scenarios/support", body: {}, now: fixedClock().now });
  assert.equal(result.status, 200);
  const body = result.json as { steps: { title: string }[]; pack: { tokens: number } | null };
  assert.ok(body.steps.length >= 4);
  assert.ok(body.pack);
  await lm.close();
});

test("web api: /api/agents reports agent and scope counts, /api/reviews lists items", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now });
  const now = clock.now;
  const support = AGENTS.find((a) => a.name === "support")!;
  const coding = AGENTS.find((a) => a.name === "coding")!;
  await lm.remember({ content: "Acme plan fact.", scope: support.scope });
  await lm.remember({ content: "Customer prefers Slack.", scope: support.scope });
  await lm.remember({ content: "Repo uses pnpm.", scope: coding.scope });

  const result = await handleApi(lm, { method: "GET", path: "/api/agents", now });
  assert.equal(result.status, 200);
  const body = result.json as {
    agents: { name: string; counts: { total: number }; scopeKey: string }[];
    scopes: { scopeKey: string; agent: string | null; counts: { total: number } }[];
    totals: { memories: number; agents: number };
  };
  assert.equal(body.totals.memories, 3);
  assert.equal(body.totals.agents, 3);
  assert.equal(body.agents.find((a) => a.name === "support")?.counts.total, 2);
  assert.equal(body.agents.find((a) => a.name === "coding")?.counts.total, 1);
  assert.equal(body.agents.find((a) => a.name === "research")?.counts.total, 0);
  assert.ok(body.scopes.some((s) => s.scopeKey === "agentId=coder" && s.agent === "coding"));

  // A contradiction creates an open review which the reviews endpoint exposes.
  await lm.remember({ content: "Customer prefers email.", scope: support.scope });
  const reviews = await handleApi(lm, { method: "GET", path: "/api/reviews", query: new URLSearchParams("status=open"), now });
  assert.equal(reviews.status, 200);
  const reviewBody = reviews.json as { reviews: { kind: string }[]; count: number };
  assert.ok(reviewBody.count >= 1);
  assert.ok(reviewBody.reviews.some((r) => r.kind === "contradiction"));

  const agentsAgain = await handleApi(lm, { method: "GET", path: "/api/agents", now });
  const withReview = agentsAgain.json as { agents: { name: string; openReviews: number }[] };
  assert.ok((withReview.agents.find((a) => a.name === "support")?.openReviews ?? 0) >= 1);
  await lm.close();
});

test("web api: health endpoint and review resolution (reason required)", async () => {
  const clock = fixedClock();
  const lm = createLumind({ dbPath: ":memory:", clock: clock.now });
  const now = clock.now;
  const scope = { userId: "usr_1" };
  const old = await lm.remember({ content: "Service timeout is 30 seconds.", scope });
  await lm.remember({ content: "Service timeout is 5 seconds.", scope });

  const health = await handleApi(lm, { method: "GET", path: "/api/health", query: new URLSearchParams("scope=userId=usr_1"), now });
  assert.equal(health.status, 200);
  const healthBody = health.json as {
    health: { total: number; contradictions: number };
    embedding: { modelId: string };
    tokenizer: { id: string };
  };
  assert.equal(healthBody.health.total, 2);
  assert.ok(healthBody.health.contradictions >= 1);
  assert.ok(healthBody.embedding.modelId.length > 0);
  assert.ok(healthBody.tokenizer.id.length > 0);

  const reviews = await lm.review({ status: "open" });
  const contradiction = reviews.find((r) => r.kind === "contradiction")!;
  assert.ok(contradiction);

  // No reason -> 400. Bad action -> 400.
  const noReason = await handleApi(lm, {
    method: "POST",
    path: `/api/reviews/${contradiction.id}/resolve`,
    body: { action: "supersede" },
    now,
  });
  assert.equal(noReason.status, 400);
  const badAction = await handleApi(lm, {
    method: "POST",
    path: `/api/reviews/${contradiction.id}/resolve`,
    body: { action: "delete-everything", reason: "test" },
    now,
  });
  assert.equal(badAction.status, 400);

  const resolved = await handleApi(lm, {
    method: "POST",
    path: `/api/reviews/${contradiction.id}/resolve`,
    body: { action: "supersede", reason: "confirmed by the owner" },
    now,
  });
  assert.equal(resolved.status, 200);
  assert.equal((await lm.inspect(old.memory.id)).memory.status, "superseded");
  await lm.close();
});
