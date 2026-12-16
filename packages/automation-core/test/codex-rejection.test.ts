import assert from "node:assert/strict";
import test from "node:test";
import { reducePrPipelineVerdicts } from "../src/capabilities/pull-request-review/index.ts";

const HEAD_SHA = "a".repeat(40);
const BOT = { id: 7, login: "codex-bot[bot]", type: "Bot" };
const SUMMARY = "<!-- codex-pull-request-review-summary -->";
const LIMIT_TEXT =
  "skipped (AI providers rate-limited/credit-stopped and fallback unavailable)";

function degradedReasons(
  lane: "code-review" | "security-review",
  body: string | null,
) {
  const isCode = lane === "code-review";
  const legs = [
    { leg: "primary", result: "failure", failureClass: "rate-limit" },
  ];
  const params = {
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: lane,
    runCodeReview: isCode,
    runSecurityReview: !isCode,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "01", partitionId: "p01" }],
    expectedCoverageMode: "full" as const,
    isSameRepo: true,
    securitySensitive: false,
    codeVerdictsByPartition: {},
    securityVerdictsByPartition: {},
    codexFallback: {
      expectedBotUserId: BOT.id,
      expectedBotLogin: BOT.login,
      comments: body === null ? [] : [{ id: 1, user: BOT, body }],
      ...(isCode ? { codeLegOutcomes: legs } : { securityLegOutcomes: legs }),
    },
  };
  return reducePrPipelineVerdicts(params).degradedReasons;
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
