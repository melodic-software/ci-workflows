import assert from "node:assert/strict";
import test from "node:test";
import type { PartitionReviewData } from "../src/capabilities/pull-request-review/index.ts";
import {
  findingsCountOf,
  HEAD_SHA,
  type ReviewLane,
  reduceReviewLane,
} from "./reduce-lane.ts";

const BOT = { id: 7, login: "codex-bot[bot]", type: "Bot" };
const RECEIPT = [
  "<!-- codex-review-receipt:v1 -->",
  "### \u{1F6E1}\uFE0F Codex Security Review",
  "Security review completed. No security issues were found in this pull request.",
  `**Reviewed commit:** \`${HEAD_SHA}\``,
].join("\n");

function reduceLane(
  lane: ReviewLane,
  anyFindings: boolean | null,
  unresolvedFindings: boolean | null,
  ownReview?: PartitionReviewData,
) {
  const verdicts = ownReview ? { p01: { data: ownReview } } : {};
  const review = {
    commit_sha: HEAD_SHA,
    has_any_findings: anyFindings,
    has_unresolved_findings: unresolvedFindings,
    status: "completed",
  };
  const state =
    lane === "code-review"
      ? { code_review: review, security_review: null }
      : { code_review: null, security_review: review };
  const legs = [
    { leg: "primary", result: "failure", failureClass: "rate-limit" },
  ];
  return reduceReviewLane(lane, legs, {
    securitySensitive: false,
    codeVerdictsByPartition: verdicts,
    securityVerdictsByPartition: verdicts,
    codexFallback: {
      expectedBotUserId: BOT.id,
      expectedBotLogin: BOT.login,
      comments: [
        {
          id: 1,
          user: BOT,
          body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`,
        },
        { id: 2, user: BOT, body: RECEIPT },
      ],
    },
  });
}

for (const lane of ["code-review", "security-review"] as const) {
  test(`${lane}: a Codex review that reported a finding has no known finding count`, () => {
    const countOf = (any: boolean | null, unresolved: boolean | null) => {
      const result = reduceLane(lane, any, unresolved);
      assert.equal(result.pipelineOutcome, "pass");
      return findingsCountOf(lane, result);
    };
    assert.equal(countOf(false, false), 0);
    assert.equal(countOf(true, false), null);
    assert.equal(countOf(null, false), null);
    if (lane === "security-review") assert.equal(countOf(null, null), 0);
  });
}

test("a lane with its own review keeps that review's finding count", () => {
  const own = {
    head_sha: HEAD_SHA,
    coverage_mode: "full",
    files_reviewed: [],
    verdict: "pass",
    findings: [],
  };
  assert.equal(reduceLane("code-review", true, true, own).codeFindingsCount, 0);
  assert.equal(
    reduceLane("security-review", true, true, own).securityFindingsCount,
    0,
  );
});
