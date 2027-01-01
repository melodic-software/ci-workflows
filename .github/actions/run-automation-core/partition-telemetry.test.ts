import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } from "#automation-core/code-hosting";

import { canReleaseReview, passFileRefusal } from "../_review-verdict/pass-file.mjs";
import { executeCommandAsync } from "./cli.ts";
import { loadPrVerdictArtifacts } from "./commands/pr-verdict-artifacts.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const HEAD = "a".repeat(40);
const RUN_ATTEMPT = 2;
const load = createRequire(import.meta.url);
const { makeTemporaryDirectory } = load(
  path.join(ROOT, ".github/scripts/temporary-directories.cjs"),
);
const { parseWorkflow } = load(path.join(ROOT, ".github/scripts/workflow-yaml.cjs"));
const telemetryInputs: Record<string, string> = parseWorkflow(
  readFileSync(path.join(ROOT, ".github/workflows/_execute-agent.yml"), "utf8"),
).jobs["run-agent"].steps.find((step: { id?: string }) => step.id === "emit-telemetry").with;

type Stage = "code-review" | "security-review";

interface Leg {
  readonly partition: string;
  readonly leg: "primary" | "fallback";
  readonly failureClass: string;
  readonly handoff?: boolean;
  readonly fallbackReason?: string;
  readonly attempt?: number;
  readonly appended?: string;
}

const primary = (partition: string, failureClass: string, more = {}): Leg => ({
  partition,
  leg: "primary",
  failureClass,
  handoff: true,
  ...more,
});
const fallback = (partition: string, failureClass: string, more = {}): Leg => ({
  partition,
  leg: "fallback",
  failureClass,
  fallbackReason: "limit-stop",
  ...more,
});
const limited = (partition: string, more = {}) => [
  primary(partition, "rate-limit", more),
  fallback(partition, "rate-limit", more),
];

async function emit(otelDir: string, stage: Stage, leg: Leg) {
  const legId = `p${leg.partition}-${leg.leg}`;
  const attempt = String(leg.attempt ?? RUN_ATTEMPT);
  const artifact = path.join(otelDir, `automation-otel-${stage}-${legId}-${attempt}`);
  const input = (name: string) =>
    (telemetryInputs[name] ?? "").replace(/^.*inputs\.leg-id.*$/u, legId);
  const payloadFile = path.join(artifact, "payload.json");
  const telemetryFile = path.join(artifact, "telemetry.jsonl");
  const { buildTelemetryPayload } = await import(
    String(path.join(ROOT, ".github/actions/publish-stage-telemetry/stage-payload.mjs"))
  );
  mkdirSync(artifact, { recursive: true });
  writeFileSync(
    payloadFile,
    JSON.stringify(
      buildTelemetryPayload({
        PIPELINE_NAME: "run-agent-stage",
        STAGE: stage,
        LEG_ID: input("leg-id"),
        PARTITION_ID: input("partition-id"),
        TASK_RESULT: "failure",
        FAILURE_CLASS: leg.failureClass,
        HANDOFF: String(leg.handoff ?? false),
        HANDOFF_REASON: "limit-stop",
        FALLBACK_REASON: leg.fallbackReason ?? "",
        RUN_ID: "1",
        RUN_ATTEMPT: attempt,
        GITHUB_REPOSITORY: "example/repo",
        OTEL_FILE: telemetryFile,
        LIFECYCLE_FILE: path.join(artifact, "lifecycle-event.v1.jsonl"),
        ROLLUP_FILE: path.join(artifact, "rollup.jsonl"),
      }),
    ),
  );
  await executeCommandAsync({ command: "emit-telemetry", workspaceDir: ROOT, payloadFile });
  if (leg.appended) appendFileSync(telemetryFile, leg.appended);
}

async function emitAll(stage: Stage, legs: readonly Leg[]) {
  const otelDir: string = makeTemporaryDirectory("partition-telemetry-");
  for (const leg of legs) await emit(otelDir, stage, leg);
  return otelDir;
}

interface ReviewOptions {
  readonly stage?: Stage;
  readonly ids?: readonly string[];
  readonly rows?: string;
  readonly verdicts?: Readonly<Record<string, string>>;
  readonly sameRepo?: boolean;
  readonly sensitive?: boolean;
  readonly switches?: object;
  readonly findings?: readonly object[];
  readonly codexFoundNothing?: boolean;
}

function codexComment(foundNothing: boolean) {
  const finished = {
    commit_sha: HEAD,
    status: "completed",
    has_any_findings: !foundNothing,
    has_unresolved_findings: false,
  };
  const states = JSON.stringify({ code_review: finished, security_review: finished });
  return {
    id: 1,
    user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN },
    updated_at: "2026-12-15T00:00:00Z",
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${states} -->`,
  };
}

async function review(
  legs: readonly Leg[],
  {
    stage = "code-review",
    ids = ["01", "02"],
    rows = "primary,success,,,;fallback,skipped,,,",
    verdicts = {},
    sameRepo = true,
    sensitive = false,
    switches = {},
    findings = [],
    codexFoundNothing,
  }: ReviewOptions = {},
) {
  const otelDir = await emitAll(stage, legs);
  const tmp: string = makeTemporaryDirectory("partition-review-");
  const outputsDir = path.join(tmp, "outputs");
  mkdirSync(outputsDir);
  for (const [id, verdict] of Object.entries(verdicts)) {
    writeFileSync(
      path.join(
        outputsDir,
        `automation-structured-output-${stage}-p${id}-primary-${RUN_ATTEMPT}.json`,
      ),
      JSON.stringify({
        verdict,
        head_sha: HEAD,
        partition_id: `p${id}`,
        coverage_mode: "partitioned",
        files_reviewed: ["a.ts"],
        summary: "Reviewed.",
        findings,
      }),
    );
  }
  const partitions = ids.map((id) => ({ id, partitionId: `p${id}` }));
  const payloadFile = path.join(tmp, "payload.json");
  const { runPrPayloadAction } = await import(
    String(path.join(ROOT, ".github/scripts/stage-pr-payloads.mjs"))
  );
  const commentsFile = path.join(tmp, "comments.json");
  if (codexFoundNothing !== undefined) {
    writeFileSync(commentsFile, JSON.stringify([codexComment(codexFoundNothing)]));
  }
  const isCode = stage === "code-review";
  const stateFile = path.join(tmp, "review-state.json");
  runPrPayloadAction("pr-reduce-payload", {
    HEAD_SHA: HEAD,
    BASE_SHA: "b".repeat(40),
    MERGE_BASE: "c".repeat(40),
    POLICY_DIGEST: "d".repeat(64),
    REVIEW_STATE_OUT_FILE: stateFile,
    CTX_RESULT: "success",
    STAGE: "all",
    RUN_CODE: String(isCode),
    RUN_SEC: String(!isCode),
    SPEC_SKIP: "true",
    RUN_ATTEMPT: String(RUN_ATTEMPT),
    PARTITION_SUMMARY_JSON: JSON.stringify({
      coverage_mode: "partitioned",
      unseen_files: [],
      partitions,
    }),
    OUTPUTS_DIR: outputsDir,
    OTEL_DIR: otelDir,
    COMMENTS_FILE: commentsFile,
    [isCode ? "CODE_LEGS" : "SEC_LEGS"]: rows,
    SEC_SENSITIVE: String(sensitive),
    IS_SAME_REPO: String(sameRepo),
    SWITCH_FLAGS: JSON.stringify(switches),
    REDUCE_PAYLOAD: payloadFile,
  });
  const payload = JSON.parse(readFileSync(payloadFile, "utf8"));
  const { outputs } = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payloadFile,
  });
  const loaded = loadPrVerdictArtifacts({
    partitions,
    outputsDir,
    otelDir,
    runAttempt: String(RUN_ATTEMPT),
  });
  const reduced = JSON.parse(outputs["result-json"] ?? "{}");
  return {
    classes: isCode ? loaded.codePartitionFailureClasses : loaded.securityPartitionFailureClasses,
    asksCodex: isCode ? payload.needCodeReview : payload.needSecurityReview,
    outcome: reduced.pipelineOutcome,
    holdReasons: reduced.holdReasons.join("\n"),
    state: JSON.parse(readFileSync(stateFile, "utf8")),
  };
}

async function select(legs: readonly Leg[], ids: readonly string[], prior: object) {
  const { selectPendingPartitionsPlan } = await import(
    String(path.join(ROOT, ".github/scripts/partitioned-leg-ops.mjs"))
  );
  return selectPendingPartitionsPlan({
    stage: "code-review",
    priorLeg: "primary",
    partitionMatrixJson: JSON.stringify({ partition: ids.map((id) => ({ id })) }),
    otelDir: await emitAll("code-review", legs),
    runAttempt: String(RUN_ATTEMPT),
    ...prior,
  });
}

test("every handed-off partition of a split review gets a fallback leg", async () => {
  const plan = await select(
    [
      primary("01", "rate-limit"),
      primary("02", "shell-failed", { handoff: false }),
      primary("03", "schema-invalid"),
    ],
    ["01", "02", "03"],
    { priorResult: "success", priorHandoff: "true" },
  );
  assert.deepEqual(plan.pending, [{ id: "01" }, { id: "03" }]);
  assert.equal(plan.fallbackReason, "limit-stop");
});

test("one partition gets a fallback leg when its primary job handed off", async () => {
  const earlier = primary("01", "shell-failed", { attempt: 1, handoff: false });
  for (const [record, priorResult, priorHandoff, reason] of [
    [earlier, "success", "true", "auth"],
    [primary("01", "rate-limit"), "failure", "true", "limit-stop"],
    [primary("01", "shell-failed", { handoff: false }), "failure", "false", ""],
  ] as const) {
    const plan = await select([record], ["01"], {
      priorResult,
      priorHandoff,
      priorHandoffReason: "auth",
    });
    assert.equal(plan.run, reason !== "");
    assert.equal(plan.fallbackReason, reason);
  }
});

for (const stage of ["code-review", "security-review"] as const) {
  test(`a split ${stage} whose every leg hit a limit counts as a limit stop`, async () => {
    const legs = [primary("01", "rate-limit"), fallback("01", "credit-stop"), ...limited("02")];
    const reduced = await review(legs, { stage });
    assert.deepEqual(reduced.classes, { p01: "credit-stop", p02: "rate-limit" });
    assert.equal(reduced.asksCodex, true);
    assert.equal(reduced.outcome, "waiting");
    assert.equal(reduced.holdReasons, "");
    const sensitive = await review(legs, { stage, sensitive: true });
    const isSecurity = stage === "security-review";
    assert.equal(sensitive.outcome, isSecurity ? "waiting" : "hold");
    assert.match(sensitive.holdReasons, isSecurity ? /^$/u : /was not planned/u);
  });
}

test("a split review asks Codex when only some partitions hit a limit", async () => {
  const reduced = await review(limited("01"), {
    verdicts: { "02": "pass" },
    rows: "primary,failure,rate-limit,rate-limit,true;fallback,success,,,",
  });
  assert.equal(reduced.asksCodex, true);
  assert.equal(reduced.outcome, "waiting");
});

test("the result file names the commit, the refused stage and the parts that still need a review", async () => {
  const resetsAt = "2026-12-11T08:00:00.000Z";
  const { state } = await review(limited("01"), {
    verdicts: { "02": "pass" },
    rows: `primary,failure,rate-limit,rate-limit,true,${resetsAt};fallback,failure,rate-limit,rate-limit,`,
  });
  assert.equal(state.head_sha, HEAD);
  assert.equal(state.waiting.resetsAt, resetsAt);
  assert.deepEqual(state.waiting.stages, ["code-review"]);
  const parts = state.code_review.partitions.map((part: Record<string, string>) => [
    part.partition_id,
    part.verdict,
  ]);
  assert.deepEqual(parts, [
    ["p01", "waiting"],
    ["p02", "pass"],
  ]);
  const passed = await review([], { verdicts: { "01": "pass", "02": "pass" } });
  assert.equal(passed.outcome, "pass");
  assert.equal(passed.state.waiting, undefined);
});

test("an escalation next to a part that Codex covered can be released, or passes as a reviewed change", async () => {
  const rows = "primary,failure,rate-limit,rate-limit,true;fallback,failure,rate-limit,rate-limit,";
  const finding = { severity: "warning", path: "a.ts", line: 1, message: "Weak check." };
  for (const [stage, severity, codexFoundNothing, outcome] of [
    ["code-review", "warning", true, "hold"],
    ["security-review", "error", true, "hold"],
    ["security-review", "warning", true, "pass"],
    ["security-review", "warning", false, "pass"],
  ] as const) {
    const reviewed = await review(limited("01"), {
      stage,
      verdicts: { "02": "escalate" },
      rows,
      findings: [{ ...finding, severity }],
      codexFoundNothing,
    });
    const label = `${stage} ${severity} ${codexFoundNothing}`;
    assert.equal(reviewed.outcome, outcome, label);
    assert.equal(reviewed.state.waiting, undefined, label);
    const result = reviewed.state[stage.replace("-", "_")];
    const state = { ...reviewed.state, run_id: 1, code_review: result, security_review: result };
    assert.deepEqual(
      result.partitions.map((part: Record<string, string>) => [part.verdict, part.provenance]),
      [
        ["pass", "codex-fallback"],
        ["escalate", "primary"],
      ],
      label,
    );
    const refusal = passFileRefusal(JSON.stringify(state), {
      repository: state.repository,
      run: { id: state.run_id, run_attempt: state.run_attempt },
      prNumber: state.pr_number,
      headSha: HEAD,
      baseRef: state.base_ref,
    } as Parameters<typeof passFileRefusal>[1]);
    if (outcome === "pass") assert.equal(refusal, "", label);
    else assert.ok(canReleaseReview({ ...state, held: { specStatus: "skip" } }), label);
  }
});

test("a split review asks Codex when its provider is off", async () => {
  const reduced = await review([], { switches: { codeProviderDisabled: true } });
  assert.equal(reduced.asksCodex, true);
});

test("a split review with every verdict doesn't ask Codex", async () => {
  const reduced = await review(limited("01"), {
    verdicts: { "01": "pass", "02": "pass" },
    rows: "primary,failure,rate-limit,rate-limit,true;fallback,skipped,,,",
  });
  assert.equal(reduced.asksCodex, false);
  assert.equal(reduced.outcome, "pass");
});

const BLOCKING: readonly [string, readonly Leg[], string | undefined][] = [
  [
    "a refused primary and a limited fallback",
    [primary("01", "schema-invalid"), fallback("01", "rate-limit")],
    "schema-invalid",
  ],
  [
    "a limited primary and a failed fallback",
    [primary("01", "rate-limit"), fallback("01", "shell-failed")],
    "shell-failed",
  ],
  [
    "a failed primary that never handed off",
    [primary("01", "shell-failed", { handoff: false })],
    "shell-failed",
  ],
  ["no record", [], undefined],
  ["a primary record with no class", [primary("01", ""), fallback("01", "rate-limit")], undefined],
  ["a fallback record with no class", [primary("01", "rate-limit"), fallback("01", "")], undefined],
  ["no fallback record", [primary("01", "rate-limit")], undefined],
  ["no primary record", [fallback("01", "rate-limit")], undefined],
  [
    "a record that ends in a broken line",
    [primary("01", "rate-limit"), fallback("01", "rate-limit", { appended: "{\n" })],
    undefined,
  ],
  ["only earlier records", limited("01", { attempt: 1 }), undefined],
  [
    "an earlier fallback record",
    [primary("01", "rate-limit"), fallback("01", "rate-limit", { attempt: 1 })],
    undefined,
  ],
  [
    "an earlier fallback record for a missing credential",
    [fallback("01", "rate-limit", { attempt: 1, fallbackReason: "no-key" })],
    undefined,
  ],
  [
    "an earlier refused primary and a limited fallback",
    [primary("01", "schema-invalid", { attempt: 1 }), fallback("01", "rate-limit")],
    "schema-invalid",
  ],
];

for (const [name, legs, failureClass] of BLOCKING) {
  test(`one partition with ${name} fails a split review`, async () => {
    const reduced = await review([...legs, ...limited("02")]);
    assert.equal(reduced.classes.p01, failureClass);
    assert.equal(reduced.asksCodex, false);
    assert.equal(reduced.outcome, "fail");
  });
}

test("a split review with findings or from a fork fails beside a limit stop", async () => {
  const findings = await review(limited("01"), { verdicts: { "02": "changes-requested" } });
  assert.equal(findings.outcome, "fail");
  const fork = await review([...limited("01"), ...limited("02")], { sameRepo: false });
  assert.equal(fork.asksCodex, true);
  assert.equal(fork.outcome, "fail");
});

test("the latest attempt of each leg up to this run's counts", async () => {
  const { classes } = await review([
    primary("01", "shell-failed", { attempt: 1, handoff: false }),
    ...limited("01"),
    primary("01", "auth", { attempt: 3 }),
    ...limited("02"),
  ]);
  assert.equal(classes.p01, "rate-limit");
});

test("a fallback that ran because the first credential is missing counts alone", async () => {
  const { classes } = await review([
    fallback("01", "rate-limit", { fallbackReason: "no-key" }),
    ...limited("02"),
  ]);
  assert.equal(classes.p01, "rate-limit");
});

const LIMIT_ROW = "primary,failure,rate-limit,rate-limit,true";
const SINGLE: readonly [string, readonly Leg[], string, boolean, string][] = [
  [
    "a failed fallback row",
    limited("01"),
    `${LIMIT_ROW};fallback,failure,shell-failed,shell-failed,`,
    false,
    "fail",
  ],
  [
    "an earlier failed record that a later one replaced",
    [primary("01", "auth", { attempt: 1 }), ...limited("01")],
    `${LIMIT_ROW};fallback,failure,rate-limit,rate-limit,`,
    true,
    "waiting",
  ],
  [
    "an earlier failed fallback with no later record",
    [primary("01", "rate-limit", { attempt: 1 }), fallback("01", "shell-failed", { attempt: 1 })],
    `${LIMIT_ROW};fallback,skipped,,,`,
    true,
    "fail",
  ],
  [
    "only earlier records",
    limited("01", { attempt: 1 }),
    "primary,skipped,,,;fallback,skipped,,,",
    false,
    "fail",
  ],
  [
    "a failed fallback that only its record shows",
    [primary("01", "rate-limit"), fallback("01", "shell-failed")],
    `${LIMIT_ROW};fallback,skipped,,,`,
    true,
    "fail",
  ],
];

for (const [name, legs, rows, asksCodex, outcome] of SINGLE) {
  test(`a review with one partition and ${name} ends as ${outcome}`, async () => {
    const reduced = await review(legs, { ids: ["01"], rows });
    assert.equal(reduced.asksCodex, asksCodex);
    assert.equal(reduced.outcome, outcome);
  });
}
