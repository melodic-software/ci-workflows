import assert from "node:assert/strict";
import test from "node:test";
import { reducePrPipelineVerdicts } from "../src/capabilities/pull-request-review/index.ts";
import { apiError, runLeg, toolCall, toolResult } from "./run-leg.ts";

const HEAD_SHA = "a".repeat(40);

const REFUSED = [
  toolCall("doc-1", "StructuredOutput"),
  toolResult(
    "doc-1",
    'Output does not match required schema: /verdict: must be equal to one of the allowed values: ["pass","fail"]',
    true,
  ),
];
const FAILED_READ = [
  toolCall("read-1", "Read"),
  toolResult("read-1", "File does not exist.", true),
];
const ACCEPTED = [
  toolCall("doc-2", "StructuredOutput"),
  toolResult("doc-2", "Structured output provided successfully", false),
];
const SUBAGENT_REFUSED = [
  toolCall("doc-3", "StructuredOutput", "agent-1"),
  toolResult("doc-3", "Output does not match", true, "agent-1"),
];
const RATE_LIMIT = apiError("API Error: 429 Too Many Requests", 429);
const CREDIT_STOP = apiError("Credit balance is too low", 400);
const AUTH_FAILED = apiError("Invalid API key", 401);

function reduceSpec(failureClass: string | undefined, specMode = "enforcing") {
  return reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "spec-verify",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    specMode,
    specResult: "failure",
    specArtifactData: null,
    partitions: [],
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: {
      isSameRepo: true,
      specLegOutcomes: [
        {
          leg: "spec-verify",
          result: "failure",
          ...(failureClass !== undefined ? { failureClass } : {}),
        },
      ],
    },
  });
}

for (const [limit, stop, handoffReason] of [
  ["rate-limit", RATE_LIMIT, "limit-stop"],
  ["credit-stop", CREDIT_STOP, "credit-stop"],
] as const) {
  for (const stage of ["code-review", "security-review", "spec-verify"]) {
    test(`${stage}: a refused document then ${limit} is recorded as schema-invalid and still hands off`, async () => {
      const report = await runLeg(stage, [...REFUSED, stop], 1);
      assert.equal(report.runResult.status, "error");
      assert.equal(report.runResult.failureClass, "schema-invalid");
      assert.equal(report.outcome.handoffReason, handoffReason);
      assert.notEqual(report.outcome.stopReason, "schema-invalid");
      assert.ok(
        report.outcome.harnessProblems?.includes(
          `the structured output was refused before the leg stopped (${limit})`,
        ),
      );
    });

    test(`${stage}: ${limit} with no refused document keeps its class`, async () => {
      for (const events of [
        [stop],
        [...REFUSED, ...ACCEPTED, stop],
        [...SUBAGENT_REFUSED, stop],
        [...FAILED_READ, stop],
        [...ACCEPTED, stop],
      ]) {
        const report = await runLeg(stage, events, 1);
        assert.equal(report.runResult.failureClass, limit);
        assert.equal(report.outcome.handoffReason, handoffReason);
        assert.doesNotMatch(
          (report.outcome.harnessProblems ?? []).join(),
          /refused/u,
        );
      }
    });
  }
}

test("a document refused after an accepted one counts", async () => {
  const events = [...ACCEPTED, ...REFUSED, RATE_LIMIT];
  const report = await runLeg("code-review", events, 1);
  assert.equal(report.runResult.failureClass, "schema-invalid");
});

test("a refused document changes no other outcome", async () => {
  const work = await runLeg("work-implementation", [...REFUSED, RATE_LIMIT], 1);
  assert.equal(work.runResult.failureClass, "rate-limit");

  const auth = await runLeg("spec-verify", [...REFUSED, AUTH_FAILED], 1);
  assert.equal(auth.runResult.failureClass, "auth");

  const accepted = {
    type: "result",
    subtype: "success",
    structured_output: { verdict: "pass" },
  };
  const corrected = await runLeg("spec-verify", [...REFUSED, accepted], 0);
  assert.equal(corrected.runResult.status, "pass");
  assert.equal(corrected.runResult.failureClass, undefined);

  const acceptedThenLimit = await runLeg(
    "spec-verify",
    [...REFUSED, accepted, RATE_LIMIT],
    1,
  );
  assert.equal(acceptedThenLimit.runResult.failureClass, "rate-limit");
});

test("spec-verify holds after a refused document and still degrades on a plain limit stop", async () => {
  const refused = await runLeg("spec-verify", [...REFUSED, RATE_LIMIT], 1);
  const held = reduceSpec(refused.runResult.failureClass);
  assert.equal(held.specStatus, "hold");
  assert.equal(held.verifyHold, true);
  assert.equal(held.pipelineOutcome, "hold");

  const plain = await runLeg("spec-verify", [RATE_LIMIT], 1);
  const degraded = reduceSpec(plain.runResult.failureClass);
  assert.equal(degraded.specStatus, "skip");
  assert.equal(degraded.verifyHold, false);
  assert.equal(degraded.pipelineOutcome, "pass");

  const advisory = reduceSpec(refused.runResult.failureClass, "advisory");
  assert.equal(advisory.specStatus, "hold");
  assert.equal(advisory.pipelineOutcome, "pass");
});

function reduceReview(
  lane: "code-review" | "security-review",
  legClasses: readonly (string | undefined)[],
) {
  const isCode = lane === "code-review";
  const legs = legClasses.map((failureClass, index) => ({
    leg: index === 0 ? "primary" : "fallback",
    result: "failure",
    handoff: index === 0,
    ...(failureClass !== undefined ? { failureClass } : {}),
  }));
  return reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: lane,
    runCodeReview: isCode,
    runSecurityReview: !isCode,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    securitySensitive: false,
    partitions: [{ id: "01", partitionId: "p01" }],
    expectedCoverageMode: "full",
    isSameRepo: true,
    codexFallback: isCode
      ? { codeLegOutcomes: legs }
      : { securityLegOutcomes: legs },
    degradation: { isSameRepo: true },
  });
}

for (const lane of ["code-review", "security-review"] as const) {
  test(`${lane}: the verdict uses the first leg's recorded class`, async () => {
    const refused = await runLeg(lane, [...REFUSED, RATE_LIMIT], 1);
    const blocked = reduceReview(lane, [
      refused.runResult.failureClass,
      "rate-limit",
    ]);
    assert.equal(blocked.pipelineOutcome, "fail");
    assert.equal(
      reduceReview(lane, ["rate-limit", "rate-limit"]).pipelineOutcome,
      "pass",
    );
  });
}
