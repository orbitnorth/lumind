import test from "node:test";
import assert from "node:assert/strict";
import {
  answerStyleSystemPrompt,
  composeEvidence,
  createLumind,
  detectAnswerStyle,
  resolveAnswerStyle,
} from "../packages/sdk/src/index.ts";

test("compose: currency sum deduplicates repeated purchases and cites [E#]", () => {
  const res = composeEvidence("How much total money have I spent on bike-related expenses?", [
    { refTag: "E1", text: "I took my bike in for a tune-up and paid $25 for a chain replacement and $40 for bike lights.", date: "2023-05-05", role: "user" },
    { refTag: "E2", text: "I recently got new bike lights installed for $40 on my bike.", date: "2023-05-05", role: "user" },
    { refTag: "E3", text: "At the bike shop I bought my Bell Zephyr helmet for $120.", date: "2023-05-05", role: "user" },
    { refTag: "E4", text: "Here are tips for saving money on bike repairs.", date: "2023-05-05", role: "assistant" },
  ]);
  assert.equal(res.kind, "currency_sum");
  assert.equal(res.confidence, "high");
  assert.equal(res.total, 185);
  assert.equal(res.unit, "USD");
  assert.ok(res.summaryLines[0]?.includes("$185"));
  assert.ok(res.summaryLines[0]?.includes("[E1]") && res.summaryLines[0]?.includes("[E3]"));
});

test("compose: duration sum handles word numbers, mixed formats, approx, and ranges", () => {
  const hours = composeEvidence("How many hours in total did I spend driving to my three road trip destinations combined?", [
    { refTag: "E1", text: "I drove 4 hours to Outer Banks for a road trip.", date: "2023-05-24", role: "user" },
    { refTag: "E2", text: "I drove 6 hours to Washington D.C. on my road trip.", date: "2023-05-24", role: "user" },
    { refTag: "E3", text: "On my road trip to the Tennessee mountains I drove 5 hours.", date: "2023-05-28", role: "user" },
  ]);
  assert.equal(hours.kind, "duration_sum");
  assert.equal(hours.confidence, "high");
  assert.equal(hours.total, 15);
  assert.equal(hours.unit, "hours");

  const mixed = composeEvidence("How many hours in total did I spend practicing guitar?", [
    { refTag: "E1", text: "I practiced guitar for 1h 30m today.", date: "2023-05-20", role: "user" },
    { refTag: "E2", text: "Another guitar practice session lasted 90 mins.", date: "2023-05-21", role: "user" },
    { refTag: "E3", text: "Today I did 2 hrs of guitar drills.", date: "2023-05-22", role: "user" },
  ]);
  assert.equal(mixed.kind, "duration_sum");
  assert.equal(mixed.confidence, "high");
  assert.equal(mixed.total, 5);

  const weeks = composeEvidence("How many weeks in total did it take me to watch Marvel and Star Wars?", [
    { refTag: "E1", text: "I watched all 22 Marvel movies in two weeks.", date: "2023-05-21", role: "user" },
    { refTag: "E2", text: "I finished a Star Wars marathon in a week and a half.", date: "2023-05-21", role: "user" },
  ]);
  assert.equal(weeks.kind, "duration_sum");
  assert.equal(weeks.confidence, "high");
  assert.equal(weeks.total, 3.5);
  assert.equal(weeks.unit, "weeks");

  const approx = composeEvidence("How many hours in total did I spend painting?", [
    { refTag: "E1", text: "I spent about 3 hours painting the living room.", date: "2023-05-10", role: "user" },
    { refTag: "E2", text: "I spent 2 hours painting the hallway.", date: "2023-05-11", role: "user" },
  ]);
  assert.equal(approx.kind, "duration_sum");
  assert.equal(approx.confidence, "medium");

  const ranged = composeEvidence("How many hours in total did I spend painting?", [
    { refTag: "E1", text: "I spent 2-3 hours painting the bedroom.", date: "2023-05-10", role: "user" },
    { refTag: "E2", text: "I spent 4 hours painting the kitchen.", date: "2023-05-11", role: "user" },
    { refTag: "E3", text: "I spent 1 hour painting the door.", date: "2023-05-12", role: "user" },
  ]);
  assert.equal(ranged.kind, "duration_sum");
  assert.equal(ranged.confidence, "low");
});

test("compose: generic numeric unit sum totals miles cleanly", () => {
  const res = composeEvidence("How many miles in total did I run this week?", [
    { refTag: "E1", text: "I went for a 3.5 miles run in the park.", date: "2023-05-01", role: "user" },
    { refTag: "E2", text: "Today I completed a 5 miles morning run.", date: "2023-05-03", role: "user" },
  ]);
  assert.equal(res.kind, "numeric_sum");
  assert.equal(res.confidence, "high");
  assert.equal(res.total, 8.5);
  assert.equal(res.unit, "miles");
});

test("compose: date difference computes exact calendar days between aspects", () => {
  const res = composeEvidence("How many days before the 'Rack Fest' did I attend 'Turbocharged Tuesdays'?", [
    { refTag: "E1", text: "I attended Turbocharged Tuesdays on June 10, 2023.", date: "2023-06-28", role: "user" },
    { refTag: "E2", text: "I went to Rack Fest on June 14, 2023.", date: "2023-06-28", role: "user" },
  ]);
  assert.equal(res.kind, "date_diff");
  assert.equal(res.confidence, "high");
  assert.equal(res.total, 4);
  assert.equal(res.unit, "days");
  assert.ok(res.summaryLines[0]?.includes("4 days (5 days inclusive)"));
});

test("compose: temporal ordering handles relative resolved dates and suppresses ambiguous order", () => {
  const ordered = composeEvidence("Which did I finish first, the 'Kitchen Shelf' or the 'Garden Fence'?", [
    {
      refTag: "E1",
      text: "I finished building the Kitchen Shelf yesterday.",
      date: "2023-05-15",
      role: "user",
      resolvedDates: [{ raw: "yesterday", date: "2023-05-14" }],
    },
    {
      refTag: "E2",
      text: "I finished painting the Garden Fence last week.",
      date: "2023-05-15",
      role: "user",
      resolvedDates: [{ raw: "last week", date: "2023-05-08" }],
    },
  ]);
  assert.equal(ordered.kind, "temporal_order");
  assert.equal(ordered.confidence, "high");
  assert.ok(ordered.summaryLines[0]?.includes("2023-05-08"));
  assert.ok(ordered.summaryLines[0]?.includes("2023-05-14"));
  assert.ok(ordered.summaryLines[0]?.includes('earliest: "garden fence" [E2]'));

  const ambiguous = composeEvidence("Which did I finish first, the 'Kitchen Shelf' or the 'Garden Fence'?", [
    { refTag: "E1", text: "I finished the Kitchen Shelf last month.", date: "2023-05-15", role: "user" },
    { refTag: "E2", text: "I finished the Garden Fence.", date: "2023-05-15", role: "user" },
  ]);
  assert.equal(ambiguous.kind, "temporal_order");
  assert.equal(ambiguous.confidence, "low");
  assert.equal(ambiguous.summaryLines.length, 0);

  // Multiple inline dates in one turn (e.g. pre-order vs delivery) must stay low confidence
  const multiDate = composeEvidence("Which device did I get first, the 'Samsung Galaxy S22' or the 'Dell XPS 13'?", [
    { refTag: "E1", text: "I got the Samsung Galaxy S22 on February 20, 2023.", date: "2023-03-01", role: "user" },
    { refTag: "E2", text: "I pre-ordered the Dell XPS 13 on January 28, 2023 and it arrived February 25, 2023.", date: "2023-03-01", role: "user" },
  ]);
  assert.equal(multiDate.kind, "temporal_order");
  assert.equal(multiDate.confidence, "low");
  assert.equal(multiDate.summaryLines.length, 0);
});

test("compose: conflict-aware latest fact picks newer dated value", () => {
  const attr = composeEvidence("Where do I currently live?", [
    { refTag: "E1", text: "I live in Austin.", date: "2023-01-10", role: "user" },
    { refTag: "E2", text: "I moved to Chicago.", date: "2023-06-02", role: "user" },
  ]);
  assert.equal(attr.kind, "latest_fact");
  assert.equal(attr.confidence, "high");
  assert.ok(attr.conflictNote?.includes("2023-06-02 | E2"));
  assert.ok(attr.conflictNote?.includes("2023-01-10 | E1"));

  const metric = composeEvidence("What is my current personal best 5k time?", [
    { refTag: "E1", text: "My personal best 5k time is 27:12.", date: "2023-02-01", role: "user" },
    { refTag: "E2", text: "I set a new personal best 5k time of 25:50!", date: "2023-05-12", role: "user" },
  ]);
  assert.equal(metric.kind, "latest_fact");
  assert.equal(metric.confidence, "high");
  assert.ok(metric.summaryLines[0]?.includes("25:50"));
  assert.ok(metric.summaryLines[0]?.includes("27:12"));

  // Historical anecdote ("last year") must not supersede a recent personal best
  const anecdote = composeEvidence("What was my personal best time in the charity 5K run?", [
    { refTag: "E1", text: "I did a 5K charity run and finished in 27:12.", date: "2023-03-19", role: "user" },
    { refTag: "E2", text: "I've done a 5K run last year, but it took me 45 minutes to complete.", date: "2023-10-01", role: "user" },
  ]);
  assert.equal(anecdote.kind, "none");
});

test("compose: generic count/list extracts distinct user facts with [E#] cites", () => {
  const res = composeEvidence("How many projects am I working on?", [
    { refTag: "E1", text: "I started working on Project Atlas this week.", date: "2023-05-01", role: "user" },
    { refTag: "E2", text: "My second side project is Project Beacon.", date: "2023-05-04", role: "user" },
    { refTag: "E3", text: "I just kicked off Project Comet.", date: "2023-05-09", role: "user" },
    { refTag: "E4", text: "Great! Working on multiple projects takes planning.", date: "2023-05-09", role: "assistant" },
  ]);
  assert.equal(res.kind, "item_list");
  assert.equal(res.confidence, "high");
  assert.equal(res.total, 3);
  assert.equal(res.unit, "items");
  assert.ok(res.summaryLines.some((l) => l.includes("Project Atlas") && l.includes("| E1]")));
  assert.ok(res.summaryLines.some((l) => l.includes("Project Comet") && l.includes("| E3]")));
});

test("answerStyle: detection, override, prompt formatting, and confidence guard in SDK pack()", async () => {
  assert.equal(detectAnswerStyle("Can you suggest a hotel for my trip to Miami?"), "preference");
  assert.equal(detectAnswerStyle("What did you suggest for my trip to Miami?"), "factual");
  assert.equal(detectAnswerStyle("How many books did I finish this year?"), "counting");
  assert.equal(detectAnswerStyle("Which device did I set up first, the thermostat or router?"), "temporal");
  assert.equal(detectAnswerStyle("What is my Wi-Fi password?"), "factual");
  assert.equal(detectAnswerStyle("Would Alice likely enjoy a quiet vegetarian cafe?"), "inference");
  assert.equal(detectAnswerStyle("What personality traits might Bob say Alice has?"), "inference");
  assert.equal(detectAnswerStyle("What would Alice's commute likely be?"), "inference");
  assert.equal(detectAnswerStyle("What did you say about Alice's commute?"), "factual");
  assert.ok(answerStyleSystemPrompt("inference").includes("evidence-grounded"));
  assert.equal(resolveAnswerStyle("What is my Wi-Fi password?", "preference"), "preference");
  assert.equal(resolveAnswerStyle("What is my Wi-Fi password?", "strict"), "strict");
  assert.equal(resolveAnswerStyle("How much did I spend?", "compose"), "compose");
  assert.ok(answerStyleSystemPrompt("strict").includes("only the provided context"));
  assert.ok(answerStyleSystemPrompt("compose").includes("Computed Signals"));
  assert.ok(answerStyleSystemPrompt("preference").toLowerCase().includes("preferences"));
  assert.ok(answerStyleSystemPrompt("counting").toLowerCase().includes("double-counting"));

  const lm = createLumind({ dbPath: ":memory:", clock: () => "2023-06-01T00:00:00.000Z" });
  const scope = { userId: "u1" };
  await lm.remember({ content: "I paid $25 for a bike chain replacement.", scope, metadata: { sessionDate: "2023/05/01", role: "user" } });
  await lm.remember({ content: "I bought bike lights for $40.", scope, metadata: { sessionDate: "2023/05/02", role: "user" } });
  const packed = await lm.pack({
    query: "How much total money have I spent on bike expenses?",
    scope,
    budgetTokens: 600,
    answerStyle: "auto",
  });
  assert.equal(packed.manifest.answerStyle, "counting");
  assert.ok(packed.manifest.answerStylePrompt && packed.manifest.answerStylePrompt.length > 20);
  assert.equal(packed.manifest.composed?.kind, "currency_sum");
  assert.equal(packed.manifest.composed?.confidence, "high");
  assert.equal(packed.manifest.composed?.total, 65);
  assert.ok(packed.context.includes("## Computed Signals"));
  assert.ok(packed.context.includes("$65"));
  await lm.close();

  // Medium-confidence (approx) composed signal must NOT emit ## Computed Signals
  const lm2 = createLumind({ dbPath: ":memory:", clock: () => "2023-06-01T00:00:00.000Z" });
  await lm2.remember({ content: "I paid about $25 for a bike chain replacement.", scope, metadata: { sessionDate: "2023/05/01", role: "user" } });
  await lm2.remember({ content: "I bought bike lights for $40.", scope, metadata: { sessionDate: "2023/05/02", role: "user" } });
  const packedApprox = await lm2.pack({
    query: "How much total money have I spent on bike expenses?",
    scope,
    budgetTokens: 600,
    answerStyle: "auto",
  });
  assert.equal(packedApprox.manifest.composed?.kind, "currency_sum");
  assert.equal(packedApprox.manifest.composed?.confidence, "medium");
  assert.ok(!packedApprox.context.includes("## Computed Signals"));
  await lm2.close();
});
