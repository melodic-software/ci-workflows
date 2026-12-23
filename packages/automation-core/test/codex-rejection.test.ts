import assert from "node:assert/strict";
import test from "node:test";
import { HEAD_SHA, type ReviewLane, reduceReviewLane } from "./reduce-lane.ts";

const BOT = { id: 7, login: "codex-bot[bot]", type: "Bot" };
const SUMMARY = "<!-- codex-pull-request-review-summary -->";
const LIMIT_TEXT =
  "skipped (AI providers rate-limited/credit-stopped and fallback unavailable)";

function degradedReasons(lane: ReviewLane, body: string | null) {
  const legs = [
    { leg: "primary", result: "failure", failureClass: "rate-limit" },
  ];
  return reduceReviewLane(lane, legs, {
    securitySensitive: false,
    codexFallback: {
      expectedBotUserId: BOT.id,
      expectedBotLogin: BOT.login,
      comments: body === null ? [] : [{ id: 1, user: BOT, body }],
    },
  }).degradedReasons;
}

const CLEAN = {
  commit_sha: HEAD_SHA,
  has_any_findings: false,
  has_unresolved_findings: false,
  status: "completed",
};

for (const lane of ["code-review", "security-review"] as const) {
  const key = lane === "code-review" ? "code_review" : "security_review";
  const summary = (review: object | null) =>
    `${SUMMARY}\n<!-- codex-review-state:v1 ${JSON.stringify({
      code_review: null,
      security_review: null,
      [key]: review,
    })} -->`;

  for (const [body, category] of [
    [
      summary({ ...CLEAN, commit_sha: "b".repeat(40) }),
      "it is for another commit",
    ],
    [summary({ ...CLEAN, status: "running" }), "it is not finished"],
    [
      summary({ ...CLEAN, has_unresolved_findings: null }),
      "its findings are not known to be clear",
    ],
    [summary(null), "it has no result for this review"],
    [
      `${SUMMARY}\n<!-- codex-review-state:v1 {oops -->`,
      "it could not be read",
    ],
  ] as const) {
    test(`${lane}: the skip text says why Codex's result wasn't used: ${category}`, () => {
      assert.deepEqual(degradedReasons(lane, body), [
        `${lane} ${LIMIT_TEXT}; Codex result not used: ${category}`,
      ]);
    });
  }

  test(`${lane}: the skip text is unchanged when Codex left no result`, () => {
    assert.deepEqual(degradedReasons(lane, null), [`${lane} ${LIMIT_TEXT}`]);
  });

  test(`${lane}: a Codex result that was used isn't called rejected`, () => {
    assert.deepEqual(degradedReasons(lane, summary(CLEAN)), []);
  });
}
