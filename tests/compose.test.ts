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
  assert.equal(res.total, 185);
  assert.equal(res.unit, "USD");
  assert.ok(res.summaryLines[0]?.includes("$185"));
  assert.ok(res.summaryLines[0]?.includes("[E1]") && res.summaryLines[0]?.includes("[E3]"));
});

test("compose: duration sum handles word numbers and 'a week and a half'", () => {
  const hours = composeEvidence("How many hours in total did I spend driving to my three road trip destinations combined?", [
    { refTag: "E1", text: "I drove 4 hours to Outer Banks for a road trip.", date: "2023-05-24", role: "user" },
    { refTag: "E2", text: "I drove 6 hours to Washington D.C. on my road trip.", date: "2023-05-24", role: "user" },
    { refTag: "E3", text: "On my road trip to the Tennessee mountains I drove 5 hours.", date: "2023-05-28", role: "user" },
  ]);
  assert.equal(hours.kind, "duration_sum");
  assert.equal(hours.total, 15);
  assert.equal(hours.unit, "hours");

  const weeks = composeEvidence("How many weeks in total did it take me to watch Marvel and Star Wars?", [
    { refTag: "E1", text: "I watched all 22 Marvel movies in two weeks.", date: "2023-05-21", role: "user" },
    { refTag: "E2", text: "I finished a Star Wars marathon in a week and a half.", date: "2023-05-21", role: "user" },
  ]);
  assert.equal(weeks.kind, "duration_sum");
  assert.equal(weeks.total, 3.5);
  assert.equal(weeks.unit, "weeks");
});

test("compose: date difference computes exact calendar days between aspects", () => {
  const res = composeEvidence("How many days before the 'Rack Fest' did I attend 'Turbocharged Tuesdays'?", [
    { refTag: "E1", text: "I attended Turbocharged Tuesdays on June 10, 2023.", date: "2023-06-28", role: "user" },
    { refTag: "E2", text: "I went to Rack Fest on June 14, 2023.", date: "2023-06-28", role: "user" },
  ]);
  assert.equal(res.kind, "date_diff");
  assert.equal(res.total, 4);
  assert.equal(res.unit, "days");
  assert.ok(res.summaryLines[0]?.includes("4 days (5 days inclusive)"));
});

test("answerStyle: detection, override, prompt formatting, and SDK manifest wiring", async () => {
  assert.equal(detectAnswerStyle("Can you suggest a hotel for my trip to Miami?"), "preference");
  assert.equal(detectAnswerStyle("What did you suggest for my trip to Miami?"), "factual");
  assert.equal(detectAnswerStyle("How many books did I finish this year?"), "counting");
  assert.equal(detectAnswerStyle("Which device did I set up first, the thermostat or router?"), "temporal");
  assert.equal(detectAnswerStyle("What is my Wi-Fi password?"), "factual");
  assert.equal(resolveAnswerStyle("What is my Wi-Fi password?", "preference"), "preference");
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
  assert.equal(packed.manifest.composed?.total, 65);
  assert.ok(packed.context.includes("## Computed Signals"));
  assert.ok(packed.context.includes("$65"));
  lm.close();
});
