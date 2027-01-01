import assert from "node:assert/strict";
import test from "node:test";

import { evaluateWorkEligibility } from "#automation-core/capabilities/work-admission";

import { getCandidateSkipReason, parseLatestFailureMarker } from "./automation-work-markers.mjs";

const until = "2026-10-05T15:00:00Z";
const deadline = Date.parse(until);
const comment = (fields) => ({
  user: { type: "Bot", login: "github-actions[bot]" },
  body: `<!-- automation-work-failure ${fields} -->`,
});
const limit = comment(`class=rate-limit next-after=${until}`);
const checkpoint = comment(`class=max-turns attempt=1 next-after=${until}`);
const exhausted = comment("class=max-turns attempt=1");
function evaluate(comments, nowMs) {
  const latestFailure = parseLatestFailureMarker(comments);
  const reason = getCandidateSkipReason({ size: "small", latestFailure, nowMs });
  const decision = evaluateWorkEligibility(
    { workItemId: "7", state: "open", workStatus: "agent-ready", latestFailure },
    { policy: { enabled: true }, nowMs },
  );
  return { reason, decision };
}

test("a rate limit or older checkpoint cannot resume a newer max-turns failure", () => {
  for (const comments of [
    [limit, exhausted],
    [checkpoint, exhausted],
    [exhausted, limit],
  ]) {
    const { reason, decision } = evaluate(comments, deadline + 1);
    assert.match(reason, /class=max-turns/u);
    assert.equal(decision.reasonCode, "failure-circuit-breaker");
  }
});

test("a failure of unknown time still counts after the build label is added again", () => {
  const labelEvents = { nodes: [{ createdAt: until, label: { name: "run:implement" } }] };
  assert.equal(parseLatestFailureMarker([exhausted], { labelEvents })?.failureClass, "max-turns");
  const older = { ...exhausted, createdAt: "2026-10-05T14:00:00Z" };
  assert.equal(parseLatestFailureMarker([older], { labelEvents }), null);
});

test("a max-turns checkpoint resumes after its cooldown", () => {
  const before = evaluate([exhausted, checkpoint], deadline - 1);
  assert.match(before.reason, /cooldown/u);
  assert.equal(before.decision.reasonCode, "active-cooldown");
  const after = evaluate([exhausted, checkpoint], deadline + 1);
  assert.equal(after.reason, "");
  assert.equal(after.decision.eligible, true);
});
