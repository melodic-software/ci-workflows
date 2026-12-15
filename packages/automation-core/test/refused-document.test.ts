import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reducePrPipelineVerdicts } from "../src/capabilities/pull-request-review/index.ts";
import { createExecutionPipeline } from "../src/shared/agent-execution/index.ts";

const HEAD_SHA = "a".repeat(40);
const ZERO_SHA = "0".repeat(40);

function toolCall(id: string, name: string, parent: string | null = null) {
  return {
    type: "assistant",
    parent_tool_use_id: parent,
    message: { content: [{ type: "tool_use", id, name, input: {} }] },
  };
}

function toolResult(
  id: string,
  content: string,
  isError: boolean,
  parent: string | null = null,
) {
  return {
    type: "user",
    parent_tool_use_id: parent,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  };
}

function stopped(result: string) {
  return { type: "result", subtype: "success", is_error: true, result };
}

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
const RATE_LIMIT = stopped("API Error: 429 Too Many Requests");
const CREDIT_STOP = stopped("Credit balance is too low");
const AUTH_FAILED = stopped("Invalid API key");

async function runLeg(
  stage: string,
  events: readonly object[],
  exitCode: number,
) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "refused-document-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });
  try {
    return await createExecutionPipeline({
      processExecutor: async () => ({
        exitCode,
        stdout: events.map((event) => JSON.stringify(event)).join("\n"),
        stderr: "",
      }),
    }).run({
      runId: "gh-run-1",
      capability: "pull-request-review",
      stage,
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
        catalogSha: ZERO_SHA,
      },
      judgeProvenance: {
        catalogSha: ZERO_SHA,
        resolvedModelId: "claude-opus-4-6",
        rubricHash: "0".repeat(64),
      },
      jsonSchema: {
        type: "object",
        properties: { verdict: { enum: ["pass", "fail"] } },
        required: ["verdict"],
      },
      invocation: {
        promptPath: "",
        workingDir: tempRoot,
        stage,
        model: "claude-opus-4-6",
        maxTurns: 10,
        allowedTools: ["read"],
        sandbox: {
          workspaceDir: tempRoot,
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "external",
        },
        traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        credential: {
          provider: "oidc-token-broker",
          authMode: "oauth-secret",
          envVar: "CLAUDE_CODE_OAUTH_TOKEN",
          secretName: "CLAUDE_CODE_OAUTH_TOKEN",
          value: "made-up-value",
        },
      },
      outputDir,
      promptText: "Review the change.",
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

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
