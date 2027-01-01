import test from "node:test";
import assert from "node:assert/strict";
import { checkContradiction, createLumind } from "../packages/sdk/src/index.ts";
import { fixedClock } from "./helpers.ts";

test("contradiction: heuristic flags a preference conflict and ignores unrelated facts", () => {
  const conflict = checkContradiction("Customer prefers invoices by email.", "Customer prefers invoices by Slack.");
  assert.equal(conflict.candidate, true);
  assert.equal(conflict.kind, "contradiction");
  assert.ok(conflict.sharedTerms.includes("invoices"));

  const unrelated = checkContradiction("Customer prefers invoices by email.", "The office opens at 9am.");
  assert.equal(unrelated.candidate, false);

  const compatible = checkContradiction("Customer prefers invoices by email.", "Customer is on the Enterprise plan.");
  assert.equal(compatible.candidate, false);

  // Numbers changed on the same topic => update, not a hard contradiction.
  const update = checkContradiction("Service timeout is 30 seconds.", "Service timeout is 5 seconds.");
  assert.equal(update.candidate, true);
  assert.equal(update.kind, "update");
});

test("contradiction: review is created, both memories stay active, pack suppresses the older", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  const old = await lm.remember({ content: "Service timeout is 30 seconds.", scope: { agentId: "ops" } });
  const fresh = await lm.remember({ content: "Service timeout is 5 seconds.", scope: { agentId: "ops" } });

  assert.equal(fresh.contradictions.length, 1);
  assert.equal(fresh.contradictions[0]?.memoryId, old.memory.id);

  // Nothing was invalidated by the write.
  assert.equal((await lm.inspect(old.memory.id)).memory.status, "active");
  assert.equal((await lm.inspect(fresh.memory.id)).memory.status, "active");

  const packed = await lm.pack({ query: "service timeout", scope: { agentId: "ops" }, budgetTokens: 100 });
  assert.ok(packed.context.includes("5 seconds"));
  assert.ok(!packed.context.includes("30 seconds"));
  const suppressed = packed.manifest.excluded.find((e) => e.memoryId === old.memory.id);
  assert.equal(suppressed?.reason, "contradiction");
  assert.match(suppressed?.detail ?? "", /suppressed by newer/);

  const review = (await lm.review()).find((r) => r.kind === "contradiction" && r.memoryId === old.memory.id);
  assert.ok(review);
  await lm.resolveReview(review.id, "supersede", { reason: "confirmed by the owner" });
  assert.equal((await lm.inspect(old.memory.id)).memory.status, "superseded");
  await lm.close();
});

test("contradiction: suppression can be turned off per pack", async () => {
  const lm = createLumind({ dbPath: ":memory:", clock: fixedClock().now });
  await lm.remember({ content: "Service timeout is 30 seconds.", scope: { agentId: "ops" } });
  await lm.remember({ content: "Service timeout is 5 seconds.", scope: { agentId: "ops" } });
  const packed = await lm.pack({
    query: "service timeout",
    scope: { agentId: "ops" },
    budgetTokens: 100,
    suppressContradictions: false,
  });
  assert.ok(packed.context.includes("30 seconds"));
  assert.ok(packed.context.includes("5 seconds"));
  await lm.close();
});

test("contradiction: catches common value-slot updates (review-only heuristic)", () => {
  const cases: [string, string][] = [
    ["Deploys happen on Fridays.", "Deploys happen on Tuesdays."],
    ["Plan is Enterprise.", "Plan is Starter."],
    ["The owner is Alice.", "The owner is Bob."],
    ["Customer timezone is UTC.", "Customer timezone is CET."],
  ];
  for (const [a, b] of cases) {
    const r = checkContradiction(a, b);
    assert.equal(r.candidate, true, `expected candidate: ${a} / ${b} (${r.reason})`);
  }

  // Different aspects of the same subject should not be flagged as contradiction.
  const aspect = checkContradiction("Meeting is on Monday.", "Meeting is with Alice.");
  assert.equal(aspect.candidate, false);
});

test("contradiction: long conversational chunks with numbered lists are not falsely suppressed", () => {
  const a = "Here are 5 tips for your garden and starting seeds indoors: 1. Start tomato seeds in warm soil 6 weeks before frost. 2. Keep soil moist under grow lights for 14 hours. 3. Thin seedlings when they reach 3 inches tall. 4. Harden off plants for 7 days outside. 5. Transplant into beds.";
  const b = "Here are 5 tips for your garden and starting flowers indoors: 1. Start marigold seeds in trays 4 weeks before frost. 2. Water gently under bright lights for 12 hours. 3. Space seedlings 2 inches apart. 4. Wait until temperatures stay above 50 degrees. 5. Transplant into sunny borders.";
  const r = checkContradiction(a, b);
  assert.equal(r.candidate, false, `unexpected false positive: ${r.reason}`);

  const distinctEvents = checkContradiction("I planted tomatoes on May 1.", "I planted marigolds on May 10.");
  assert.equal(distinctEvents.candidate, false, `distinct events falsely flagged: ${distinctEvents.reason}`);
});

test("contradiction: multi-sentence chat turns, questions, and 'know' != 'now' are not falsely suppressed", () => {
  // Real failure from 0edc2aef ("know" previously matched substring "now")
  const knowVsNow = checkContradiction(
    "Besides great views, I also like hotels with unique features, such as a rooftop pool. Do you know if any of these hotels have those features?",
    "I like hotels in Miami with great views of the ocean.",
  );
  assert.equal(knowVsNow.candidate, false, `know/now false positive: ${knowVsNow.reason}`);

  // Real failure from 6a1eabeb (multi-sentence request with long tail)
  const runRequest = checkContradiction(
    "I'm training for another charity 5K run coming up and I was wondering if you could give me some tips on how to improve my endurance. By the way, I'm hoping to beat my personal best time of 25:50 this time around.",
    "I'm training for another charity 5K run and wondering if you could give me some tips to improve my endurance to beat my personal best time.",
  );
  assert.equal(runRequest.candidate, false, `long-tail false positive: ${runRequest.reason}`);

  // Real failure from 830ce83f / gpt4_2312f94c (conversational negation across multi-sentence turns)
  const chatNegation = checkContradiction(
    "Miami Beach sounds fun, but I've been there before. My friend Rachel actually just moved back to the suburbs again.",
    "I am not sure about Miami Beach for this trip. Rachel moved there last year.",
  );
  assert.equal(chatNegation.candidate, false, `chat negation false positive: ${chatNegation.reason}`);
});
