import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const load = createRequire(import.meta.url);
const { evaluate } = load(path.join(ROOT, ".github/scripts/actions-expression.cjs"));
const { parseWorkflow } = load(path.join(ROOT, ".github/scripts/workflow-yaml.cjs"));
const readWorkflow = (name: string) =>
  parseWorkflow(readFileSync(path.join(ROOT, ".github/workflows", name), "utf8"));
const stageOutputs = readWorkflow("_partitioned-agent-stage.yml").on.workflow_call.outputs;

const HEAD = "a".repeat(40);
const TOKENS = {
  primary: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test-primary-123456" },
  fallback: { FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test-fallback-123456" },
};
type Login = keyof typeof TOKENS;
type Stage = "code-review" | "security-review";
type Events = readonly object[];

const RESET = "2026-12-11T08:00:00.000Z";
const LATER = "2026-12-13T08:00:00.000Z";
const epoch = (iso: string) => Date.parse(iso) / 1000;
const START = { type: "system", subtype: "init", model: "claude-opus-4-6" };
const RETRY = { type: "system", subtype: "api_retry" };
const limitEvent = (info: object) => ({ type: "rate_limit_event", rate_limit_info: info });
const rejected = (resetsAt?: string, rateLimitType = "seven_day") =>
  limitEvent({ status: "rejected", rateLimitType, ...(resetsAt && { resetsAt: epoch(resetsAt) }) });
const ended = (status: number, text: string) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: status,
  result: text,
});
const LIMIT_END = ended(429, "You've hit your weekly limit");
const WARNING = limitEvent({
  status: "allowed_warning",
  rateLimitType: "five_hour",
  resetsAt: epoch(LATER),
});

const OUTAGE_OF_2026_12_06: Events = [START, rejected(RESET), RETRY];

async function attempt(stage: Stage, login: Login, events: Events) {
  const tmp = makeTemporaryDirectory("limit-refusal-");
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Review.");
  const cleared = {
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: undefined,
  };
  const { outputs } = await withEnv({ ...cleared, ...TOKENS[login] }, () =>
    executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage,
      runProcess: async () => ({
        exitCode: 1,
        stdout: events.map((event) => JSON.stringify(event)).join("\n"),
        stderr: "",
        timedOut: false,
      }),
      payload: {
        providerId: "claude",
        promptPath,
        outputDir: path.join(tmp, "out"),
        workingDir: tmp,
        credentialKind: login === "primary" ? "subscription" : "fallback",
        fallbackReady: login === "primary",
      },
    }),
  );
  const outputFile = path.join(tmp, "github-output");
  execFileSync("bash", [path.join(ROOT, ".github/scripts/agent-stage-normalize-outputs.sh")], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: outputFile,
      ADAPTER_STEP_OUTCOME: "success",
      ADAPTER_OUTCOME: outputs.outcome,
      ADAPTER_CLASS: outputs["failure-class"],
      ADAPTER_HANDOFF: outputs.handoff,
      ADAPTER_HANDOFF_REASON: outputs["handoff-reason"],
      ADAPTER_RESETS: outputs["credential-resets"],
    },
  });
  const normalized: Record<string, string> = Object.fromEntries(
    readFileSync(outputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
  return normalized;
}

async function fallbackReasonAfter(primary: Readonly<Record<string, string>>, result: string) {
  const { selectPendingPartitionsPlan } = await import(
    String(path.join(ROOT, ".github/scripts/partitioned-leg-ops.mjs"))
  );
  return selectPendingPartitionsPlan({
    stage: "code-review",
    stageFlags: "primary=true;metered=false;partitions=1;provider=claude",
    priorLeg: "primary",
    priorResult: result,
    priorHandoff: primary.handoff,
    priorHandoffReason: primary["handoff-reason"],
    priorFailureClass: primary["failure-class"],
    partitionMatrixJson: JSON.stringify({ partition: [{ id: "01" }] }),
  }).fallbackReason;
}

async function review(stage: Stage, primaryEvents: Events, fallbackEvents: Events) {
  const primary = await attempt(stage, "primary", primaryEvents);
  const fallback = await attempt(stage, "fallback", fallbackEvents);
  const primaryResult = primary.handoff === "true" ? "success" : "failure";
  const rows = String(
    evaluate(stageOutputs["partition-outcomes"].value, {
      jobs: {
        "run-primary": { result: primaryResult, outputs: primary },
        "run-fallback": { result: "failure", outputs: fallback },
      },
    }),
  );

  const tmp = makeTemporaryDirectory("limit-refusal-review-");
  mkdirSync(path.join(tmp, "outputs"));
  const payloadFile = path.join(tmp, "payload.json");
  const { runPrPayloadAction } = await import(
    String(path.join(ROOT, ".github/scripts/stage-pr-payloads.mjs"))
  );
  const isCode = stage === "code-review";
  runPrPayloadAction("pr-reduce-payload", {
    HEAD_SHA: HEAD,
    CTX_RESULT: "success",
    STAGE: "all",
    RUN_CODE: String(isCode),
    RUN_SEC: String(!isCode),
    SPEC_SKIP: "true",
    SEC_SENSITIVE: "false",
    RUN_ATTEMPT: "1",
    PARTITION_SUMMARY_JSON: JSON.stringify({
      coverage_mode: "full",
      unseen_files: [],
      partitions: [{ id: "01", partitionId: "p01" }],
    }),
    OUTPUTS_DIR: path.join(tmp, "outputs"),
    OTEL_DIR: path.join(tmp, "outputs"),
    COMMENTS_FILE: path.join(tmp, "comments.json"),
    [isCode ? "CODE_LEGS" : "SEC_LEGS"]: rows,
    IS_SAME_REPO: "true",
    REDUCE_PAYLOAD: payloadFile,
  });
  const { outputs } = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payloadFile,
  });
  const reduced = JSON.parse(outputs["result-json"] ?? "{}");
  return {
    fallbackReason: await fallbackReasonAfter(primary, primaryResult),
    classes: [primary["failure-class"], fallback["failure-class"]],
    outcome: reduced.pipelineOutcome,
    waiting: reduced.waiting,
    degraded: reduced.degradedReasons.join("\n"),
  };
}

for (const stage of ["code-review", "security-review"] as const) {
  test(`the ${stage} of the outage of 2026-12-06 reaches the verdict with its reset time`, async () => {
    const reviewed = await review(stage, OUTAGE_OF_2026_12_06, OUTAGE_OF_2026_12_06);
    assert.deepEqual(reviewed.classes, ["rate-limit", "rate-limit"]);
    assert.equal(reviewed.fallbackReason, "limit-stop");
    assert.equal(reviewed.outcome, "waiting");
    assert.deepEqual(reviewed.waiting, {
      resetsAt: RESET,
      failureClasses: ["rate-limit"],
      stages: [stage],
      needsApproval: false,
    });
    assert.match(reviewed.degraded, new RegExp(`limit resets at ${RESET}`, "u"));
  });
}

test("the time of two refusals is the earlier one, and one that names no time does not hide the other", async () => {
  for (const [first, second, expected] of [
    [LATER, RESET, RESET],
    [RESET, LATER, RESET],
    [undefined, RESET, RESET],
    [RESET, undefined, RESET],
  ] as const) {
    const { degraded, waiting } = await review(
      "code-review",
      [START, rejected(first), RETRY],
      [START, rejected(second), RETRY],
    );
    assert.match(degraded, new RegExp(`limit resets at ${expected}`, "u"));
    assert.equal(waiting.resetsAt, expected);
  }
});

test("a refusal that names no time stays a limit without a time", async () => {
  const unnamed = [START, WARNING, rejected(), LIMIT_END];
  const reviewed = await review("code-review", unnamed, unnamed);
  assert.deepEqual(reviewed.classes, ["rate-limit", "rate-limit"]);
  assert.equal(reviewed.outcome, "waiting");
  assert.equal(reviewed.waiting.resetsAt, null);
  assert.match(reviewed.degraded, /AI providers down/u);
  assert.doesNotMatch(reviewed.degraded, /resets at/u);
});

for (const [name, events, resets] of [
  ["that ends in a retry", OUTAGE_OF_2026_12_06, RESET],
  ["that ends with a result", [START, rejected(RESET), LIMIT_END], RESET],
  [
    "in snake case",
    [START, limitEvent({ status: "rejected", resets_at: epoch(RESET) }), LIMIT_END],
    RESET,
  ],
  ["for a window with an unknown name", [START, rejected(RESET, "nine_day"), LIMIT_END], RESET],
  ["without a time", [START, rejected(), LIMIT_END], ""],
] as const) {
  test(`a refusal ${name} is a limit`, async () => {
    const run = await attempt("code-review", "primary", events);
    assert.equal(run["failure-class"], "rate-limit");
    assert.equal(run["handoff-reason"], "limit-stop");
    assert.equal(run["credential-resets"], resets);
  });
}

for (const [name, end, failureClass, fallbackReason, outcome] of [
  ["login error", ended(401, "Invalid API key"), "auth", "auth", "waiting"],
  ["provider outage", ended(503, "Service unavailable"), "overloaded", "", "waiting"],
  ["request that the provider rejects", ended(400, "Bad request"), "shell-failed", "", "fail"],
  [
    "crash",
    { type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] },
    "shell-failed",
    "",
    "fail",
  ],
] as const) {
  test(`a ${name} after a warning about a limit ends as ${outcome} and is not a limit`, async () => {
    const events = [START, WARNING, end];
    const run = await attempt("code-review", "primary", events);
    assert.equal(run["failure-class"], failureClass);
    assert.equal(run["credential-resets"], "");
    const reviewed = await review("code-review", events, events);
    assert.equal(reviewed.fallbackReason, fallbackReason);
    assert.equal(reviewed.outcome, outcome);
    assert.deepEqual(
      reviewed.waiting?.failureClasses,
      outcome === "waiting" ? [failureClass] : undefined,
    );
    assert.doesNotMatch(reviewed.degraded, /limit/u);
  });
}

for (const [name, fallback, policySelfEdit, outcome, stages] of [
  ["a refused merge risk check waits", "rate-limit", false, "waiting", ["merge-risk-classifier"]],
  ["a refused check of changed review rules is held", "rate-limit", true, "hold", undefined],
  ["a merge risk check that crashed is held", "shell-failed", false, "hold", undefined],
] as const) {
  test(`${name}, as the workflow passes it on`, async () => {
    const { jobs } = readWorkflow("review-pull-request.yml");
    const publish = jobs["publish-pipeline-verdict"].steps.find(
      (step: { id?: string }) => step.id === "publish",
    );
    const rows = `primary,failure,rate-limit,rate-limit,true,${RESET};fallback,failure,${fallback},${fallback},`;
    const needs = { "assess-merge-risk": { outputs: { "partition-outcomes": rows } } };
    const { resolveWorkflowOptions } = await import(
      String(path.join(ROOT, ".github/actions/resolve-workflow-options/resolve.ts"))
    );
    const options = resolveWorkflowOptions({
      optionsJson: evaluate(publish.with["options-json"], { needs }),
    });
    const payloadFile = path.join(makeTemporaryDirectory("classifier-refusal-"), "payload.json");
    const { runPrPayloadAction } = await import(
      String(path.join(ROOT, ".github/scripts/stage-pr-payloads.mjs"))
    );
    runPrPayloadAction("pr-reduce-payload", {
      HEAD_SHA: HEAD,
      CTX_RESULT: "success",
      STAGE: "all",
      SPEC_SKIP: "true",
      SEC_SENSITIVE: "false",
      CLASSIFIER_LEGS: options["classifier-legs"],
      SEMANTIC_CLASSIFIER_JSON: JSON.stringify({ run: true, mode: "enforcing", policySelfEdit }),
      PARTITION_SUMMARY_JSON: JSON.stringify({ coverage_mode: "full", partitions: [] }),
      IS_SAME_REPO: "true",
      REDUCE_PAYLOAD: payloadFile,
    });
    const { outputs } = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      workspaceDir: ROOT,
      payloadFile,
    });
    const reduced = JSON.parse(outputs["result-json"] ?? "{}");
    assert.equal(reduced.pipelineOutcome, outcome);
    assert.deepEqual(reduced.waiting?.stages, stages);
  });
}
