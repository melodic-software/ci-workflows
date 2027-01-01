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
import "#scripts/use-text-rules-fixture.cjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const HEAD = "a".repeat(40);
const load = createRequire(import.meta.url);
const { makeTemporaryDirectory } = load(
  path.join(ROOT, ".github/scripts/temporary-directories.cjs"),
);
const { parseWorkflow } = load(path.join(ROOT, ".github/scripts/workflow-yaml.cjs"));
const readYaml = (file: string) => parseWorkflow(readFileSync(path.join(ROOT, file), "utf8"));

const WORKFLOW_FILE = ".github/workflows/deploy.yml";
const ORDINARY_FILE = "src/list.ts";
const LIMIT = "failure,rate-limit,rate-limit";
const STOPPED = `primary,${LIMIT},true;fallback,${LIMIT},`;

const codex = (review: object | null) => [
  {
    id: 1,
    user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
    updated_at: "2026-12-15T00:00:00Z",
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({
      code_review: review,
      security_review: review,
    })} -->`,
  },
];
const completed = (findings: boolean | null, more = {}) => ({
  commit_sha: HEAD,
  status: "completed",
  has_any_findings: findings,
  has_unresolved_findings: findings,
  ...more,
});

const receipt = (sha: string) => ({
  id: 2,
  user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
  updated_at: "2026-12-15T00:00:00Z",
  body: `<!-- codex-review-receipt:v1 -->\n\n### \u{1F6E1}\uFE0F Codex Security Review\n\nSecurity review completed. No security issues were found in this pull request.\n\n**Reviewed commit:** \`${sha}\``,
});

interface Setup {
  readonly rows?: string;
  readonly comments?: readonly object[];
  readonly stage?: "code-review" | "security-review";
  readonly sameRepo?: boolean;
  readonly switches?: object;
  readonly sensitive?: string;
  readonly statusRequired?: boolean;
}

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
      unseen_files: [],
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
  const staged = JSON.parse(readFileSync(payloadFile, "utf8"));
  staged.codexFallback = { ...staged.codexFallback, securityFindingOnHead: false };
  writeFileSync(payloadFile, JSON.stringify(staged));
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
  ["clean Codex review", { comments: codex(completed(false)) }, "pass", "pass"],
  ["open Codex findings", { comments: codex(completed(true)) }, "fail", "fail"],
  ["unknown Codex findings", { comments: codex(completed(null)) }, "waiting", "waiting"],
  [
    "running Codex review",
    { comments: codex(completed(null, { status: "running" })) },
    "waiting",
    "waiting",
  ],
  [
    "Codex review of another commit",
    { comments: codex(completed(false, { commit_sha: "b".repeat(40) })) },
    "waiting",
    "waiting",
  ],
  [
    "resolved Codex findings",
    { comments: codex(completed(true, { has_unresolved_findings: false })) },
    "waiting",
    "pass",
  ],
  [
    "Codex findings known only to be resolved",
    { comments: codex(completed(null, { has_unresolved_findings: false })) },
    "waiting",
    "pass",
  ],
  ["clean Codex receipt", { comments: [...codex(completed(null)), receipt(HEAD)] }, "pass", "pass"],
  [
    "clean Codex receipt of another commit",
    { comments: [...codex(completed(null)), receipt("b".repeat(40))] },
    "waiting",
    "waiting",
  ],
  ["Codex switched off", { switches: { codexProviderDisabled: true } }, "waiting", "waiting"],
  ["no Codex security review", { comments: codex(null) }, "waiting", "waiting"],
  ["no Codex comment", {}, "waiting", "waiting"],
  ["credit stop without a Codex comment", { rows: CREDIT }, "waiting", "waiting"],
  ["first leg only", { rows: FIRST_ONLY }, "waiting", "waiting"],
  ["then a sign-in failure", { rows: SIGN_IN }, "fail", "fail"],
  ["fork without a Codex comment", { sameRepo: false }, "fail", "fail"],
  [
    "fork with a clean Codex review",
    { sameRepo: false, comments: codex(completed(false)) },
    "pass",
    "pass",
  ],
  [
    "fork with resolved Codex findings",
    { sameRepo: false, comments: codex(completed(true, { has_unresolved_findings: false })) },
    "waiting",
    "pass",
  ],
  [
    "security review switched off with resolved Codex findings",
    {
      switches: { securityReviewDisabled: true },
      comments: codex(completed(true, { has_unresolved_findings: false })),
    },
    "hold",
    "pass",
  ],
  [
    "security review switched off with a clean Codex review",
    { switches: { securityReviewDisabled: true }, comments: codex(completed(false)) },
    "pass",
    "pass",
  ],
  ["automation off", { switches: { automationOff: true } }, "hold", "pass"],
  ["security provider off", { switches: { securityProviderDisabled: true } }, "hold", "pass"],
  ["security review switched off", { switches: { securityReviewDisabled: true } }, "hold", "pass"],
];

for (const [name, setup, sensitive, ordinary] of CASES) {
  for (const [kind, file, expected] of [
    ["sensitive", WORKFLOW_FILE, sensitive],
    ["ordinary", ORDINARY_FILE, ordinary],
  ] as const) {
    test(`limit stop, ${name}, ${kind} change`, async () => {
      const reduced = await verdict(file, setup);
      assert.equal(reduced.pipelineOutcome, expected);
      assert.equal(reduced.shouldSetFailed, expected === "fail" || expected === "hold");
    });
  }
}

test("a security review that a limit refused waits and asks for no person", async () => {
  const reduced = await verdict(WORKFLOW_FILE);
  assert.equal(reduced.securityVerdict, "waiting");
  assert.deepEqual(reduced.waiting, { resetsAt: null, stages: ["security-review"] });
  assert.equal(reduced.degradedReasons.length, 1);
  assert.deepEqual(reduced.failureReasons, []);
  assert.deepEqual(reduced.holdReasons, []);
});

test("a security review that is switched off says why it holds", async () => {
  const reduced = await verdict(WORKFLOW_FILE, { switches: { securityReviewDisabled: true } });
  assert.equal(reduced.securityVerdict, "hold");
  assert.equal(reduced.holdReasons.length, 1);
  assert.match(reduced.holdReasons[0], /switched off.*Switch the review on/u);
});

for (const file of ["infra/runner.tf", "tailscale/policy.hujson", "docs/review/policy.md"]) {
  test(`a change to ${file} without a security review is held`, async () => {
    const switches = { securityReviewDisabled: true };
    assert.equal((await verdict(file, { switches })).pipelineOutcome, "hold");
  });
}

test("a sensitive change without a planned security review is held", () => {
  const reduce = (overrides: object = {}) =>
    reducePrPipelineVerdicts({
      headSha: HEAD,
      ctxResult: "success",
      stage: "all",
      runCodeReview: false,
      runSecurityReview: false,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      securitySensitive: true,
      partitions: [],
      expectedCoverageMode: "full",
      ...overrides,
    }).pipelineOutcome;
  assert.equal(reduce(), "hold");
  for (const exempt of [
    { securitySensitive: false },
    { stage: "code-review" },
    { securitySkipReason: "docs-only-low-risk" },
    { securityCarriedForward: { provenance: "carried" } },
    { dependabotTier: "auto" },
  ]) {
    assert.equal(reduce(exempt), "pass", JSON.stringify(exempt));
  }
});

const unseen = (filename: string, extra: object = {}) => ({
  unseen_files: [{ filename, reason: "git treats it as binary", ...extra }],
});
const cleanReview = (coverage: object) => {
  const tmp: string = makeTemporaryDirectory("unseen-");
  for (const lane of ["code-review", "security-review"]) {
    writeFileSync(
      path.join(tmp, `automation-structured-output-${lane}-p01-primary-1.json`),
      JSON.stringify({
        head_sha: HEAD,
        partition_id: "p01",
        coverage_mode: "full",
        verdict: "pass",
        files_reviewed: ["src/a.ts"],
        findings: [],
      }),
    );
  }
  return executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payload: {
      headSha: HEAD,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      specSkip: true,
      structuredOutputsDir: tmp,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [{ id: "01", partitionId: "p01", requiredFilesReviewed: ["src/a.ts"] }],
        ...coverage,
      },
    },
  }).then(({ outputs }) => JSON.parse(outputs["result-json"] ?? "{}"));
};

for (const [label, coverage, expected] of [
  ["every file was shown", { unseen_files: [] }, "pass"],
  ["a workflow was not shown", unseen(WORKFLOW_FILE), "hold"],
  ["a moved workflow was not shown", unseen("src/ci.yml", { oldFilename: WORKFLOW_FILE }), "hold"],
  ["the list of unseen files is missing", {}, "hold"],
  ["an ordinary image was not shown", unseen("assets/logo.png"), "pass"],
  ["a control file was not shown", unseen("src/AGENTS.md", { control: true }), "hold"],
  ["a workflow is left out on purpose", unseen(WORKFLOW_FILE, { skipped: true }), "pass"],
] as const) {
  test(`two passing reviews lead to ${expected} when ${label}`, async () => {
    const reduced = await cleanReview(coverage);
    assert.deepEqual([reduced.codeVerdict, reduced.securityVerdict], ["pass", "pass"]);
    assert.equal(reduced.pipelineOutcome, expected);
    assert.equal(reduced.mergeRiskHold, expected === "hold");
  });
}

test("a review policy is never skipped as documentation", async () => {
  const skips = async (filename: string) => {
    const { outputs } = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: ROOT,
      payload: { files: [{ filename, oldMode: "100644", newMode: "100644", status: "M" }] },
    });
    return outputs["security-review-skip"];
  };
  assert.equal(await skips("docs/guide/intro.md"), "true");
  assert.equal(await skips("docs/guide/REVIEW-POLICY.md"), "false");
});

test("the code review keeps its own rules", async () => {
  const reduced = await verdict(ORDINARY_FILE, { stage: "code-review" });
  assert.equal(reduced.codeVerdict, "waiting");
  assert.equal(reduced.pipelineOutcome, "waiting");
  assert.equal(reduced.degradedReasons.length, 1);
});

test("only a held change gets a hold reason", async () => {
  const reduced = await verdict(ORDINARY_FILE);
  assert.equal(reduced.securityVerdict, "waiting");
  assert.equal(reduced.degradedReasons.length, 1);
  assert.deepEqual(reduced.holdReasons, []);
});

test("a change nobody classified counts as sensitive", async () => {
  const unset = await verdict(ORDINARY_FILE, {
    sensitive: "",
    switches: { securityReviewDisabled: true },
  });
  assert.equal(unset.pipelineOutcome, "hold");
  const payload = {
    headSha: HEAD,
    ctxResult: "success",
    runSecurityReview: true,
    partitionSummary: { partitions: [{ id: "01", partitionId: "p01" }] },
    comments: [],
    isSameRepo: true,
    securityLegOutcomes: [{ leg: "fallback", result: "failure", failureClass: "rate-limit" }],
  };
  for (const securitySensitive of [undefined, null, "", 0, "false"]) {
    const { outputs } = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      workspaceDir: ROOT,
      payload: { ...payload, securitySensitive },
    });
    const reduced = JSON.parse(outputs["result-json"] ?? "{}");
    assert.equal(reduced.pipelineOutcome, "hold", String(securitySensitive));
  }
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
    degradation: { isSameRepo: true, securityReviewDisabled: true },
  });
  assert.equal(direct.pipelineOutcome, "hold");
});

for (const [filename, more, expected] of [
  [WORKFLOW_FILE, {}, true],
  [".github/actions/merge/action.yml", {}, true],
  ["src/permissions.ts", {}, true],
  ["src/trust-gate.ts", {}, true],
  ["src/secrets/read.ts", {}, true],
  [".github/CODEOWNERS", {}, true],
  [".github/scripts/stage-pr-payloads.mjs", {}, true],
  ["docs/conventions/naming.md", {}, false],
  ["plugins/demo/skills/demo/SKILL.md", {}, false],
  ["docs/old.yml", { oldFilename: WORKFLOW_FILE }, true],
  ["docs/old.yml", { previousFilename: WORKFLOW_FILE }, true],
  ["infra/runner.tf", {}, false],
  [ORDINARY_FILE, { oldFilename: null }, false],
] as const) {
  test(`${filename} ${JSON.stringify(more)} is ${expected ? "" : "not "}sensitive`, () => {
    const files = [{ filename: ORDINARY_FILE }, { filename, ...more }];
    assert.equal(isSecuritySensitiveChange({ files, filesTruncated: false }), expected);
  });
}

test("a change whose files aren't all known is sensitive", () => {
  const files = [{ filename: ORDINARY_FILE }];
  assert.equal(isSecuritySensitiveChange({ files, filesTruncated: true }), true);
  assert.equal(isSecuritySensitiveChange({ files: [], filesTruncated: false }), true);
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
  const contextWorkflow = readYaml(".github/workflows/_resolve-pr-context.yml");
  const reviewWorkflow = readYaml(".github/workflows/review-pull-request.yml");
  const resolveOptions = readYaml(".github/actions/resolve-workflow-options/action.yml");
  const publishVerdict = readYaml(".github/actions/publish-pr-verdict/action.yml");
  const context = contextWorkflow.jobs["resolve-pr-context"];
  const risk = context.steps.find((step: { id?: string }) => step.id === "risk");
  const publishStep = reviewWorkflow.jobs["publish-pipeline-verdict"].steps.find(
    (step: { id?: string }) => step.id === "publish",
  );
  const reduce = publishVerdict.runs.steps.find(
    (step: { id?: string }) => step.id === "prepare-reduce",
  );
  assert.ok(
    risk.with.command === "score-merge-risk" ||
      (risk.with.command === "batch" &&
        String(risk.with["options-json"] ?? "").includes("score-merge-risk")),
  );
  assert.equal(
    action.outputs["security-sensitive"].value,
    `\${{ steps.run.outputs.security-sensitive }}`,
  );
  assert.equal(
    context.outputs["security-sensitive"],
    `\${{ steps.risk.outputs.security-sensitive }}`,
  );
  assert.equal(
    contextWorkflow.on.workflow_call.outputs["security-sensitive"].value,
    `\${{ jobs.resolve-pr-context.outputs.security-sensitive }}`,
  );
  assert.equal(
    reviewWorkflow.jobs["resolve-pr-context"].uses,
    "$/.github/workflows/_resolve-pr-context.yml",
  );
  assert.match(publishStep.with["options-json"], /toJSON\(needs\.resolve-pr-context\.outputs\)/u);
  assert.equal(
    resolveOptions.outputs["security-sensitive"].value,
    `\${{ steps.resolve.outputs.security-sensitive }}`,
  );
  assert.equal(reduce.env.SEC_SENSITIVE, `\${{ steps.opts.outputs.security-sensitive }}`);
});

async function publishAndDecide(setup: Setup) {
  const reduced = await verdict(WORKFLOW_FILE, setup);
  const tmp: string = makeTemporaryDirectory("security-verdict-hold-");
  const env = {
    REDUCED_JSON: JSON.stringify(reduced),
    CTX_RESULT: "success",
    HEAD_SHA: HEAD,
    PR_NUMBER: "42",
    REVIEW_STATUS_REQUIRED: String(setup.statusRequired ?? true),
    COMMENT_PAYLOAD: path.join(tmp, "comment.json"),
    COMMENT_OUT: path.join(tmp, "comment.md"),
  };
  const { runPrPayloadAction } = await import(
    String(path.join(ROOT, ".github/scripts/stage-pr-payloads.mjs"))
  );
  runPrPayloadAction("pr-verdict-comment-payload", env);
  await executeCommandAsync({
    command: "render-verdict-comment",
    workspaceDir: ROOT,
    payloadFile: env.COMMENT_PAYLOAD,
  });

  const { publishPrVerdict } = await import(
    String(path.join(ROOT, ".github/scripts/automation-pr-review-ops.mjs"))
  );
  const outputs: Record<string, string> = {};
  const failures: string[] = [];
  const notices: string[] = [];
  const posted: string[] = [];
  await publishPrVerdict({
    github: {
      paginate: async () => [],
      rest: {
        issues: {
          listComments: {},
          createComment: async ({ body }: { body: string }) => posted.push(body),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      exportVariable: () => {},
      setOutput: (name: string, value: string) => {
        outputs[name] = value;
      },
      setFailed: (message: string) => failures.push(message),
      info: () => {},
      notice: (message: string) => notices.push(message),
      warning: (message: string) => failures.push(message),
    },
    env,
  });

  const repository = { nameWithOwner: "acme/demo" };
  const decide = async (pipelineOutcome: string | undefined) => {
    const decided = await executeCommandAsync({
      command: "evaluate-auto-merge",
      workspaceDir: ROOT,
      payload: {
        mergeEnabled: true,
        pipelineOutcome,
        verifyHold: outputs["verify-hold"],
        headSha: HEAD,
        pullRequest: {
          id: "PR_1",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: HEAD,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          isInMergeQueue: false,
          mergeQueue: null,
          headRepository: repository,
          baseRepository: repository,
          autoMergeRequest: { enabledAt: "2026-12-15T00:00:00Z" },
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    });
    return [decided.outputs["should-merge"], decided.outputs["should-disable"]];
  };
  assert.equal(posted.length, 1);
  assert.deepEqual(await decide(outputs["pipeline-outcome"]), ["false", "true"]);
  assert.deepEqual(await decide("pass"), ["true", "false"]);
  return { comment: posted[0] ?? "", outputs, failures, notices };
}

test("a held review reaches the comment, the job result and the merge decision", async () => {
  const switches = { securityReviewDisabled: true };
  const { comment, outputs, failures } = await publishAndDecide({ switches });
  assert.match(comment, /Pull Request Review On Hold/u);
  assert.match(comment, /security=hold security_findings=unknown/u);
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? "", /stopped \(hold\): .*switched off/u);
  assert.equal(outputs["security-review-verdict"], "hold");
});

test("a waiting security review fails the job where the review status is not required", async () => {
  const { failures, outputs } = await publishAndDecide({ statusRequired: false });
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? "", /Waits for quota, end unknown.*Do not merge/u);
  assert.equal(outputs["pipeline-outcome"], "waiting");
});

test("a waiting review reaches the comment and the merge decision, and the job does not fail", async () => {
  const resetsAt = "2026-12-11T08:00:00Z";
  for (const [rows, wait, meta] of [
    [STOPPED, "Waits for quota, end unknown", /^(?!.*resets_at=)/u],
    [
      STOPPED.replace(/,$/u, `,,${resetsAt}`),
      `Waits for quota until ${resetsAt}`,
      new RegExp(`resets_at=${resetsAt.replace("Z", "")}`, "u"),
    ],
  ] as const) {
    const { comment, outputs, failures, notices } = await publishAndDecide({ rows });
    assert.match(comment, /Pull Request Review Waits for Quota/u);
    assert.ok(comment.includes(`- ${wait}: security-review.`), comment);
    assert.match(comment.split("\n")[1] ?? "", meta);
    assert.deepEqual(failures, []);
    assert.equal(notices.length, 1);
    assert.ok(notices[0]?.includes(wait), notices[0]);
    assert.equal(outputs["pipeline-outcome"], "waiting");
  }
});

test("a file copied or renamed from a sensitive one is sensitive", async () => {
  for (const status of ["C100", "R100"]) {
    const tmp: string = makeTemporaryDirectory("security-verdict-diff-");
    const mode = `:100644 100644 ${"1".repeat(40)} ${"1".repeat(40)}`;
    const rawFile = path.join(tmp, "raw");
    const numstatFile = path.join(tmp, "numstat");
    const riskInputOutFile = path.join(tmp, "risk.json");
    writeFileSync(rawFile, `${mode} ${status}\0${WORKFLOW_FILE}\0docs/a.txt\0`);
    writeFileSync(numstatFile, `0\t0\t\0${WORKFLOW_FILE}\0docs/a.txt\0`);
    await executeCommandAsync({
      command: "partition-pr-diff",
      workspaceDir: ROOT,
      payload: {
        prNumber: 1,
        headSha: HEAD,
        rawFile,
        numstatFile,
        requireFullPatches: false,
        riskInputOutFile,
      },
    });
    const { outputs } = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: ROOT,
      payloadFile: riskInputOutFile,
    });
    assert.equal(outputs["security-sensitive"], "true", status);
  }
});
