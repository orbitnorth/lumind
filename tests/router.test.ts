import test from "node:test";
import assert from "node:assert/strict";
import { dispatchRoute, matchRoute, normalizeHash } from "../apps/inspector/public/router.js";

test("router: run route passes the agent as params[0]", () => {
  const { route, params } = matchRoute("#/run/support");
  assert.equal(route.id, "run");
  assert.deepEqual(params, ["support"], "the agent must be params[0], not params[1]");
});

test("router: trailing slash, query string, case and encoding are normalized", () => {
  assert.deepEqual(matchRoute("#/run/coding/?debug=1").params, ["coding"]);
  assert.equal(matchRoute("#/RUN/Research").route.id, "run");
  assert.deepEqual(matchRoute("#/run/support%20agent").params, ["support agent"]);
  assert.equal(matchRoute("#/agents/").route.id, "agents");
});

test("router: empty or unknown hashes fall back to overview", () => {
  assert.equal(matchRoute("").route.id, "overview");
  assert.equal(matchRoute("#/nonsense").route.id, "overview");
  assert.equal(normalizeHash(""), "#/overview");
  assert.equal(normalizeHash("#/"), "#/overview");
});

test("router: an unknown agent still reaches the run page so it can show a proper state", () => {
  const { route, params } = matchRoute("#/run/ghost");
  assert.equal(route.id, "run");
  assert.deepEqual(params, ["ghost"]);
});

test("router: dispatch hands the run agent to the renderer (regression)", () => {
  const calls: string[] = [];
  const renderers: Record<string, (params: string[]) => void> = {
    run: ([agent]) => {
      calls.push(`run:${agent}`);
    },
    overview: () => {
      calls.push("overview");
    },
  };

  const matched = dispatchRoute("#/run/support", renderers);
  matched.render(matched.params);
  assert.deepEqual(calls, ["run:support"], "the renderer receives the agent, not undefined");

  const ghost = dispatchRoute("#/run/ghost", renderers);
  ghost.render(ghost.params);
  assert.equal(calls.at(-1), "run:ghost", "unknown agents still reach the run screen");

  dispatchRoute("#/nonsense", renderers).render([]);
  assert.equal(calls.at(-1), "overview", "unknown routes fall back to overview");
});
