import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "../../shared/github-bots.ts";
import {
  assertSoundPrVerdict,
  CODEX_FALLBACK_PROVENANCE,
  DEGRADED_DETERMINISTIC_PROVENANCE,
  evaluatePrReadiness,
  FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  reducePrPipelineVerdicts,
  resolveStageDegradation,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const ONE_SHARD = Object.freeze([
  Object.freeze({
    id: "01",
    shardId: "shard-01",
    requiredFilesReviewed: Object.freeze(["src/app.ts"]),
  }),
]);
const DEGRADED_PROVENANCES = new Set([
  FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  DEGRADED_DETERMINISTIC_PROVENANCE,
]);
const VALID_PIPELINE_OUTCOMES = new Set(["pass", "hold", "fail"]);
const VALID_PR_EXIT_CODES = new Map([
  ["READY", new Set([0])],
  ["BLOCKED", new Set([2, 3, 4, 5])],
  ["WAITING", new Set([6])],
]);

/**
 * @param {Record<string, unknown>} state
 * @param {boolean} [trusted]
 */
function makeCodexComment(state, trusted = true) {
  return {
    id: 901,
    user: trusted
      ? { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" }
      : { id: 99999999, login: "spoofed-user", type: "User" },
    body: `<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`,
  };
}

/** @param {string} codexState */
function buildCodexComments(codexState) {
  switch (codexState) {
    case "none":
      return [];
    case "clean-head":
      return [
        makeCodexComment({
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "completed",
          },
          security_review: null,
        }),
      ];
    case "unresolved-findings":
      return [
        makeCodexComment({
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: true,
            has_unresolved_findings: true,
            status: "completed",
          },
          security_review: null,
        }),
      ];
    case "stale-sha":
      return [
        makeCodexComment({
          code_review: {
            commit_sha: SHA_B,
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "completed",
          },
          security_review: null,
        }),
      ];
    case "untrusted-author":
      return [
        makeCodexComment(
          {
            code_review: {
              commit_sha: SHA_A,
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
            security_review: null,
          },
          false,
        ),
      ];
    case "in-progress":
      return [
        makeCodexComment({
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "in_progress",
          },
          security_review: null,
        }),
      ];
    default:
      throw new Error(`unexpected codexState: ${codexState}`);
  }
}

test("FSM invariant: resolveStageDegradation exhaustive 384-state safety and liveness proof", () => {
  const lanes = /** @type {const} */ ([
    "code-review",
    "security-review",
    "spec-verify",
  ]);
  const bools = [false, true];
  let statesChecked = 0;

  for (const lane of lanes) {
    for (const isSameRepo of bools) {
      for (const factoryLanesOff of bools) {
        for (const stageReviewDisabled of bools) {
          for (const providerDisabled of bools) {
            for (const quotaExhausted of bools) {
              for (const codexHasUnresolvedFindings of bools) {
                for (const hasNonMissingFailure of bools) {
                  const decision = resolveStageDegradation({
                    lane,
                    isSameRepo,
                    factoryLanesOff,
                    stageReviewDisabled,
                    providerDisabled,
                    quotaExhausted,
                    codexHasUnresolvedFindings,
                    hasNonMissingFailure,
                  });
                  statesChecked += 1;

                  if (!isSameRepo) {
                    assert.equal(decision.degraded, false);
                    assert.equal(decision.provenance, "");
                  }
                  if (hasNonMissingFailure || codexHasUnresolvedFindings) {
                    assert.equal(decision.degraded, false);
                    assert.equal(decision.provenance, "");
                  }

                  const expectedDegraded =
                    isSameRepo &&
                    !hasNonMissingFailure &&
                    !codexHasUnresolvedFindings &&
                    (factoryLanesOff ||
                      stageReviewDisabled ||
                      providerDisabled ||
                      quotaExhausted);
                  assert.equal(decision.degraded, expectedDegraded);

                  if (decision.degraded) {
                    const expectedProvenance =
                      factoryLanesOff || stageReviewDisabled
                        ? FACTORY_OFF_DETERMINISTIC_PROVENANCE
                        : DEGRADED_DETERMINISTIC_PROVENANCE;
                    assert.equal(decision.provenance, expectedProvenance);
                    assert.ok(decision.reason.length > 0);
                  } else {
                    assert.equal(decision.provenance, "");
                    assert.equal(decision.reason, "");
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 384);
});

test("FSM invariant: reducePrPipelineVerdicts exhaustive 1,200-state 3-tier degradation and fail-closed proof", () => {
  const codeStates = [
    "pass",
    "changes-requested",
    "missing-quota",
    "missing-timeout",
    "missing-disabled",
  ];
  const codexStates = [
    "none",
    "clean-head",
    "unresolved-findings",
    "stale-sha",
    "untrusted-author",
    "in-progress",
  ];
  const specStates = [
    "pass",
    "fail",
    "missing-quota",
    "missing-disabled",
    "missing-timeout",
  ];
  const coverageModes = /** @type {const} */ (["full", "risk-prioritized"]);
  let statesChecked = 0;

  for (const isSameRepo of [false, true]) {
    for (const factoryLanesOff of [false, true]) {
      for (const codeState of codeStates) {
        for (const codexState of codexStates) {
          for (const specState of specStates) {
            for (const expectedCoverageMode of coverageModes) {
              /** @type {Record<string, import("./verdict-types.ts").ShardVerdictEntry | null>} */
              const codeVerdictsByShard =
                codeState === "pass"
                  ? {
                      "shard-01": {
                        leg: "api-key",
                        data: {
                          head_sha: SHA_A,
                          coverage_mode: expectedCoverageMode,
                          files_reviewed: ["src/app.ts"],
                          verdict: "pass",
                          findings: [],
                        },
                      },
                    }
                  : codeState === "changes-requested"
                    ? {
                        "shard-01": {
                          leg: "api-key",
                          data: {
                            head_sha: SHA_A,
                            coverage_mode: expectedCoverageMode,
                            files_reviewed: ["src/app.ts"],
                            verdict: "changes-requested",
                            findings: [
                              {
                                severity: "error",
                                path: "src/app.ts",
                                line: 12,
                                message: "defect",
                              },
                            ],
                          },
                        },
                      }
                    : {};

              const codeLegOutcomes =
                codeState === "missing-quota"
                  ? [
                      {
                        leg: "fallback",
                        result: "failure",
                        failureClass: "rate-limit",
                      },
                    ]
                  : codeState === "missing-timeout"
                    ? [
                        {
                          leg: "fallback",
                          result: "failure",
                          failureClass: "timeout",
                        },
                      ]
                    : [];

              const specArtifactData =
                specState === "pass"
                  ? {
                      head_sha: SHA_A,
                      verdict: "pass",
                      criteria_checked: [
                        {
                          id: "c1",
                          status: "pass",
                          exit_code: 0,
                          proof_command: "npm test",
                        },
                      ],
                    }
                  : specState === "fail"
                    ? {
                        head_sha: SHA_A,
                        verdict: "fail",
                        criteria_checked: [
                          {
                            id: "c1",
                            status: "fail",
                            exit_code: 1,
                            proof_command: "npm test",
                          },
                        ],
                      }
                    : null;

              const specLegOutcomes =
                specState === "missing-quota"
                  ? [
                      {
                        leg: "fallback",
                        result: "failure",
                        failureClass: "credit-stop",
                      },
                    ]
                  : specState === "missing-timeout"
                    ? [
                        {
                          leg: "fallback",
                          result: "failure",
                          failureClass: "timeout",
                        },
                      ]
                    : [];

              const res = reducePrPipelineVerdicts({
                headSha: SHA_A,
                ctxResult: "success",
                stage: "all",
                runCodeReview: true,
                runSecurityReview: false,
                runSpecVerify: true,
                specEnabled: true,
                specSkip: false,
                shards: ONE_SHARD,
                expectedCoverageMode,
                codeVerdictsByShard,
                specResult: specArtifactData ? "success" : "failure",
                specArtifactData,
                isSameRepo,
                degradation: {
                  isSameRepo,
                  factoryLanesOff,
                  codeProviderDisabled: codeState === "missing-disabled",
                  specProviderDisabled: specState === "missing-disabled",
                  specLegOutcomes,
                },
                codexFallback: {
                  expectedBotUserId: CODEX_BOT_USER_ID,
                  comments: buildCodexComments(codexState),
                  codeClaudeDisabled: codeState === "missing-disabled",
                  codeLegOutcomes,
                },
              });
              statesChecked += 1;

              assert.equal(
                VALID_PIPELINE_OUTCOMES.has(res.pipelineOutcome),
                true,
              );
              assert.equal(res.shouldSetFailed, res.pipelineOutcome === "fail");

              if (!isSameRepo) {
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.codeProvenance),
                  false,
                );
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.specProvenance),
                  false,
                );
              }

              if (codeState === "changes-requested") {
                assert.equal(res.codeVerdict, "changes-requested");
                assert.equal(res.pipelineOutcome, "fail");
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.codeProvenance),
                  false,
                );
              }
              if (specState === "fail") {
                assert.equal(res.specStatus, "fail");
                assert.equal(res.pipelineOutcome, "fail");
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.specProvenance),
                  false,
                );
              }

              const codeMissing = codeState.startsWith("missing-");
              if (codeMissing && codexState === "unresolved-findings") {
                assert.equal(res.codeVerdict, "fail");
                assert.equal(res.pipelineOutcome, "fail");
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.codeProvenance),
                  false,
                );
              }

              if (codeState === "missing-timeout") {
                assert.equal(res.codeVerdict, "fail");
                assert.equal(res.pipelineOutcome, "fail");
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.codeProvenance),
                  false,
                );
              }

              if (specState === "missing-timeout") {
                assert.equal(res.specStatus, "hold");
                assert.equal(res.verifyHold, true);
                assert.equal(
                  DEGRADED_PROVENANCES.has(res.specProvenance),
                  false,
                );
              }

              if (
                codexState === "stale-sha" ||
                codexState === "untrusted-author" ||
                codexState === "in-progress" ||
                codexState === "none"
              ) {
                assert.notEqual(res.codeProvenance, CODEX_FALLBACK_PROVENANCE);
              }

              if (expectedCoverageMode === "risk-prioritized") {
                assert.equal(res.verifyHold, true);
                assert.notEqual(res.pipelineOutcome, "pass");
              }
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 1200);
});

test("a spec-verify pass counts only when every criterion exits 0", () => {
  for (const [exitCode, specStatus] of [
    [0, "pass"],
    [1, "hold"],
  ]) {
    const result = reducePrPipelineVerdicts({
      headSha: SHA_A,
      ctxResult: "success",
      stage: "spec-verify",
      runCodeReview: false,
      runSecurityReview: false,
      runSpecVerify: true,
      specEnabled: true,
      specSkip: false,
      shards: ONE_SHARD,
      expectedCoverageMode: "full",
      specResult: "success",
      specArtifactData: {
        head_sha: SHA_A,
        verdict: "pass",
        criteria_checked: [
          { status: "pass", exit_code: 0, proof_command: "npm test" },
          { status: "pass", exit_code: exitCode, proof_command: "npm test" },
        ],
      },
      isSameRepo: true,
    });
    assert.equal(result.specStatus, specStatus);
    assert.equal(result.verifyHold, specStatus !== "pass");
  }
});

test("FSM invariant: evaluatePrReadiness exhaustive 1,440-state soundness and terminal classification proof", () => {
  const states = /** @type {const} */ (["OPEN", "CLOSED", "MERGED"]);
  const mergeables = /** @type {const} */ ([
    "MERGEABLE",
    "CONFLICTING",
    "UNKNOWN",
  ]);
  const checkStates = /** @type {const} */ ([
    "SUCCESS",
    "FAILURE",
    "PENDING",
    "SKIPPED",
    "NEUTRAL",
  ]);
  const reviewDecisions = /** @type {const} */ ([
    "APPROVED",
    "CHANGES_REQUESTED",
    "REVIEW_REQUIRED",
    null,
  ]);
  const cleanSet = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
  let statesChecked = 0;

  for (const state of states) {
    for (const mergeable of mergeables) {
      for (const hasThread of [false, true]) {
        for (const checkState of checkStates) {
          for (const isDraft of [false, true]) {
            for (const reviewDecision of reviewDecisions) {
              for (const ownerGatePending of [false, true]) {
                const snapshot = {
                  number: 42,
                  headSha: SHA_A,
                  baseRef: "main",
                  state,
                  isDraft,
                  mergeable,
                  reviewDecision,
                  ownerGatePending,
                  hadPreviousPassingCi: true,
                  unresolvedThreads: hasThread
                    ? [
                        {
                          id: "T1",
                          resolved: false,
                          outdated: false,
                          path: "src/app.ts",
                        },
                      ]
                    : [],
                  checks: [
                    {
                      name: "CI Status",
                      kind: /** @type {const} */ ("check"),
                      state: checkState,
                    },
                  ],
                };
                const verdict = evaluatePrReadiness(snapshot);
                statesChecked += 1;

                assert.doesNotThrow(() =>
                  assertSoundPrVerdict(snapshot, verdict),
                );
                const allowedCodes = VALID_PR_EXIT_CODES.get(verdict.status);
                if (allowedCodes === undefined) {
                  assert.fail(`unclassified verdict status: ${verdict.status}`);
                }
                assert.equal(allowedCodes.has(verdict.exitCode), true);

                const expectedReady =
                  state === "OPEN" &&
                  mergeable === "MERGEABLE" &&
                  !hasThread &&
                  cleanSet.has(checkState) &&
                  !isDraft &&
                  reviewDecision !== "CHANGES_REQUESTED" &&
                  reviewDecision !== "REVIEW_REQUIRED" &&
                  !ownerGatePending;
                assert.equal(verdict.status === "READY", expectedReady);
              }
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 1440);
});
