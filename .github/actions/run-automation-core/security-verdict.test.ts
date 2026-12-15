import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  isSecuritySensitiveChange,
  reducePrPipelineVerdicts,
} from "#automation-core";
import { executeCommandAsync } from "./cli.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const HEAD = "a".repeat(40);
const load = createRequire(import.meta.url);
const { makeTemporaryDirectory } = load(
  path.join(ROOT, ".github/scripts/temporary-directories.cjs"),
);
const { parseWorkflow } = load(
  path.join(ROOT, ".github/scripts/workflow-yaml.cjs"),
);
const readYaml = (file: string) =>
  parseWorkflow(readFileSync(path.join(ROOT, file), "utf8"));

const WORKFLOW_FILE = ".github/workflows/deploy.yml";
const ORDINARY_FILE = "src/list.ts";
const LIMIT = "failure,rate-limit,rate-limit";
const STOPPED = `primary,${LIMIT},true;fallback,${LIMIT},`;

const codex = (review: object | null) => [
  {
    id: 1,
    user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
    updated_at: "2026-12-15T00:00:00Z",
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(
      { code_review: review, security_review: review },
    )} -->`,
  },
];
const completed = (findings: boolean | null, more = {}) => ({
  commit_sha: HEAD,
  status: "completed",
  has_any_findings: findings,
  has_unresolved_findings: findings,
  ...more,
});

interface Setup {
  readonly rows?: string;
  readonly comments?: readonly object[];
  readonly stage?: "code-review" | "security-review";
  readonly sameRepo?: boolean;
  readonly switches?: object;
  readonly sensitive?: string;
}

/** Scores the change, stages the reduce payload and reduces it, as `review-pull-request.yml` does. */
async function verdict(file: string, setup: Setup = {}) {
  const tmp: string = makeTemporaryDirectory("security-verdict-");
  mkdirSync(path.join(tmp, "outputs"));
  const commentsFile = path.join(tmp, "comments.json");
  writeFileSync(commentsFile, JSON.stringify(setup.comments ?? []));
  const scored = await executeCommandAsync({
    command: "score-merge-risk",
    workspaceDir: ROOT,
    payload: { files: [{ filename: file }] },
  });
  const isCode = setup.stage === "code-review";
  const payloadFile = path.join(tmp, "payload.json");
  const { runPrPayloadAction } = await import(
    String(path.join(ROOT, ".github/scripts/stage-pr-payloads.mjs"))
  );
  runPrPayloadAction("pr-reduce-payload", {
    HEAD_SHA: HEAD,
    CTX_RESULT: "success",
    STAGE: "all",
    RUN_CODE: String(isCode),
    RUN_SEC: String(!isCode),
    SPEC_SKIP: "true",
    RUN_ATTEMPT: "1",
    PARTITION_SUMMARY_JSON: JSON.stringify({
      coverage_mode: "full",
      partitions: [{ id: "01", partitionId: "p01" }],
    }),
    OUTPUTS_DIR: path.join(tmp, "outputs"),
    OTEL_DIR: tmp,
    COMMENTS_FILE: commentsFile,
    [isCode ? "CODE_LEGS" : "SEC_LEGS"]: setup.rows ?? STOPPED,
    SEC_SENSITIVE: setup.sensitive ?? scored.outputs["security-sensitive"],
    IS_SAME_REPO: String(setup.sameRepo ?? true),
    SWITCH_FLAGS: JSON.stringify(setup.switches ?? {}),
    REDUCE_PAYLOAD: payloadFile,
  });
  const { outputs } = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payloadFile,
  });
  return JSON.parse(outputs["result-json"] ?? "{}");
}

const CREDIT = STOPPED.replaceAll("rate-limit", "credit-stop");
const FIRST_ONLY = `primary,${LIMIT},true;fallback,skipped,,,`;
const SIGN_IN = `primary,${LIMIT},true;fallback,failure,auth,auth,`;
const CASES: readonly [string, Setup, string, string][] = [
  [
    "a clean Codex review",
    { comments: codex(completed(false)) },
    "pass",
    "pass",
  ],
  ["open Codex findings", { comments: codex(completed(true)) }, "fail", "fail"],
  [
    "a Codex review with unknown findings",
    { comments: codex(completed(null)) },
    "hold",
    "pass",
  ],
  [
    "a Codex review that still runs",
    { comments: codex(completed(null, { status: "running" })) },
    "hold",
    "pass",
  ],
  [
    "a Codex review of another commit",
    { comments: codex(completed(false, { commit_sha: "b".repeat(40) })) },
    "hold",
    "pass",
  ],
  ["no Codex security review", { comments: codex(null) }, "hold", "pass"],
  ["no Codex comment", {}, "hold", "pass"],
  ["no credit and no Codex comment", { rows: CREDIT }, "hold", "pass"],
  ["only its first leg at a limit", { rows: FIRST_ONLY }, "hold", "pass"],
  ["a sign-in failure after a limit", { rows: SIGN_IN }, "fail", "fail"],
  ["no Codex comment on a fork", { sameRepo: false }, "fail", "fail"],
  [
    "a clean Codex review on a fork",
    { sameRepo: false, comments: codex(completed(false)) },
    "pass",
    "pass",
  ],
  [
    "the security review switched off",
    { switches: { securityReviewDisabled: true } },
    "pass",
    "pass",
  ],
];

for (const [name, setup, sensitive, ordinary] of CASES) {
  for (const [kind, file, expected] of [
    ["sensitive", WORKFLOW_FILE, sensitive],
    ["ordinary", ORDINARY_FILE, ordinary],
  ] as const) {
    test(`a stopped security review of ${kind === "sensitive" ? "a" : "an"} ${kind} change with ${name}: ${expected}`, async () => {
      const reduced = await verdict(file, setup);
      assert.equal(reduced.pipelineOutcome, expected);
      assert.equal(reduced.shouldSetFailed, expected !== "pass");
    });
  }
}

test("a held security review says why and how to continue", async () => {
  const reduced = await verdict(WORKFLOW_FILE);
  assert.equal(reduced.securityVerdict, "hold");
  assert.equal(reduced.securityProvenance, "");
  assert.equal(reduced.holdReasons.length, 1);
  assert.match(reduced.holdReasons[0], /usage limit.*Re-run all jobs/u);
  assert.deepEqual(reduced.failureReasons, []);
  assert.deepEqual(reduced.degradedReasons, []);
});

test("the code review keeps its own rules", async () => {
  const reduced = await verdict(WORKFLOW_FILE, { stage: "code-review" });
  assert.equal(reduced.codeVerdict, "skip");
  assert.equal(reduced.pipelineOutcome, "pass");
  assert.equal(reduced.degradedReasons.length, 1);
});

test("an ordinary change reports why its security review was skipped", async () => {
  const reduced = await verdict(ORDINARY_FILE);
  assert.equal(reduced.securityVerdict, "skip");
  assert.equal(reduced.degradedReasons.length, 1);
  assert.deepEqual(reduced.holdReasons, []);
});

test("a change nobody classified counts as sensitive", async () => {
  const unset = await verdict(ORDINARY_FILE, { sensitive: "" });
  assert.equal(unset.pipelineOutcome, "hold");
  const payload = {
    headSha: HEAD,
    ctxResult: "success",
    runSecurityReview: true,
    partitionSummary: { partitions: [{ id: "01", partitionId: "p01" }] },
    comments: [],
    isSameRepo: true,
    securityLegOutcomes: [
      { leg: "fallback", result: "failure", failureClass: "rate-limit" },
    ],
  };
  const { outputs } = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payload,
  });
  const reduced = JSON.parse(outputs["result-json"] ?? "{}");
  assert.equal(reduced.pipelineOutcome, "hold");
  const direct = reducePrPipelineVerdicts({
    ...payload,
    stage: "all",
    runCodeReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: payload.partitionSummary.partitions,
    expectedCoverageMode: "full",
    codexFallback: payload,
  });
  assert.equal(direct.pipelineOutcome, "hold");
});

for (const [filename, more, expected] of [
  [WORKFLOW_FILE, {}, true],
  [".github/actions/merge/action.yml", {}, true],
  ["src/permissions.ts", {}, true],
  ["src/trust-gate.ts", {}, true],
  ["src/secrets/read.ts", {}, true],
  ["docs/old.yml", { oldFilename: WORKFLOW_FILE }, true],
  ["docs/old.yml", { previousFilename: WORKFLOW_FILE }, true],
  ["infra/runner.tf", {}, false],
  [ORDINARY_FILE, { oldFilename: null }, false],
] as const) {
  test(`${filename} ${JSON.stringify(more)} is ${expected ? "" : "not "}sensitive`, () => {
    const files = [{ filename: ORDINARY_FILE }, { filename, ...more }];
    assert.equal(
      isSecuritySensitiveChange({ files, filesTruncated: false }),
      expected,
    );
  });
}

test("a change whose files aren't all known is sensitive", () => {
  const files = [{ filename: ORDINARY_FILE }];
  assert.equal(
    isSecuritySensitiveChange({ files, filesTruncated: true }),
    true,
  );
  assert.equal(
    isSecuritySensitiveChange({ files: [], filesTruncated: false }),
    true,
  );
});

test("scoring reports a cut file list as sensitive", async () => {
  for (const filesTruncated of [true, false]) {
    const { outputs } = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: ROOT,
      payload: { files: [{ filename: ORDINARY_FILE }], filesTruncated },
    });
    assert.equal(outputs["security-sensitive"], String(filesTruncated));
  }
});

test("the workflow passes the classification from the scoring step to the verdict", () => {
  const action = readYaml(".github/actions/run-automation-core/action.yml");
  const { jobs } = readYaml(".github/workflows/review-pull-request.yml");
  const context = jobs["resolve-pr-context"];
  const risk = context.steps.find(
    (step: { id?: string }) => step.id === "risk",
  );
  const reduce = jobs["publish-pipeline-verdict"].steps.find(
    (step: { id?: string }) => step.id === "prepare-reduce",
  );
  assert.equal(risk.with.command, "score-merge-risk");
  assert.equal(
    action.outputs["security-sensitive"].value,
    `\${{ steps.run.outputs.security-sensitive }}`,
  );
  assert.equal(
    context.outputs["security-sensitive"],
    `\${{ steps.risk.outputs.security-sensitive }}`,
  );
  assert.equal(
    reduce.env.SEC_SENSITIVE,
    `\${{ needs.resolve-pr-context.outputs.security-sensitive }}`,
  );
});
