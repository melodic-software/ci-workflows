"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const loadStage = () => import("./stage-workflow-payload.mjs");

const RUN_ENV = {
  GITHUB_REPOSITORY: "o/r",
  GITHUB_SERVER_URL: "https://github.test",
  GITHUB_RUN_ID: "101",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_SHA: "abc",
  MUTATION_BASE_SHA: "base",
  RESOLVED_MODEL: "m",
};

async function stage(kind, env) {
  const { stageWorkflowPayload } = await loadStage();
  const tmp = makeTemporaryDirectory("stage-payload-");
  const githubOutput = path.join(tmp, "github-output.txt");
  const file = path.join(tmp, `${kind}.json`);
  stageWorkflowPayload(kind, {
    RUNNER_TEMP: tmp,
    GITHUB_OUTPUT: githubOutput,
    EVAL_PAYLOAD: file,
    OUTCOME_PAYLOAD: file,
    COMMENT_PAYLOAD: file,
    ...env,
  });
  const text = fs.readFileSync(file, "utf8").replaceAll(tmp, "<tmp>");
  const output = fs.existsSync(githubOutput)
    ? fs.readFileSync(githubOutput, "utf8").replaceAll(tmp, "<tmp>")
    : "";
  return { text, output };
}

const pretty = (payload) => `${JSON.stringify(payload, null, 2)}\n`;

test("architecture payloads default to a file named after the kind", async () => {
  assert.deepEqual(await stage("arch-context-payload", { ...RUN_ENV, SCAN_PARTITION: "p" }), {
    text: pretty({
      partition: "p",
      repository: "o/r",
      headSha: "abc",
      telemetryDir: "<tmp>/telemetry",
      contextOutputFile: "<tmp>/arch-context/context.json",
    }),
    output: "artifact-name=arch-scan-context-101-2\n",
  });
  assert.deepEqual(await stage("arch-filter-payload", RUN_ENV), {
    text: pretty({
      partition: "",
      repository: "o/r",
      workflowRunId: "101",
      workflowRunUrl: "https://github.test/o/r/actions/runs/101",
      headSha: "abc",
      structuredOutputsDir: "<tmp>/arch-outputs",
      existingIssuesFile: "",
      sealPublicKey: "",
      telemetryAvailable: false,
      model: "m",
      sealedOutputFile: "<tmp>/arch-sealed/sealed-architecture-disclosures.v1.json",
      reportOutputFile: "<tmp>/arch-report/arch-scan-report-101-2.v1.json",
      proposalsOutputFile: "<tmp>/arch-proposals.json",
      summaryOutputFile: "<tmp>/arch-summary.md",
    }),
    output:
      "report-file=<tmp>/arch-report/arch-scan-report-101-2.v1.json\nproposals-file=<tmp>/arch-proposals.json\nsummary-file=<tmp>/arch-summary.md\nsealed-dir=<tmp>/arch-sealed\n",
  });
});

test("mutation payloads default to a file named after the kind", async () => {
  assert.deepEqual(await stage("mutation-resolve-payload", {}), {
    text: pretty({
      baseSha: "",
      headSha: "",
      contextOutputFile: "<tmp>/mutation-gen-context/context.json",
    }),
    output: "artifact-name=mutation-gen-context-0-1\n",
  });
  assert.deepEqual(await stage("mutation-partition-payload", RUN_ENV), {
    text: pretty({
      baseSha: "base",
      headSha: "abc",
      structuredOutputsDir: "<tmp>/mutation-gen-outputs",
      partitionsDir: "<tmp>/mutation-partitions",
    }),
    output: "artifact-name=mutation-partitions-101-2\npartitions-dir=<tmp>/mutation-partitions\n",
  });
  assert.deepEqual(await stage("mutation-exec-payload", { ...RUN_ENV, PARTITION_INDEX: "3" }), {
    text: pretty({
      partitionSpecFile: "<tmp>/mutation-partitions/partition-00.v1.json",
      receiptOutputFile: "<tmp>/mutation-receipt/receipt-03.v1.json",
    }),
    output: "artifact-name=mutation-receipt-3-101-2\nreceipt-dir=<tmp>/mutation-receipt\n",
  });
  assert.deepEqual(await stage("mutation-triage-payload", RUN_ENV), {
    text: pretty({
      baseSha: "base",
      headSha: "abc",
      receiptsDir: "<tmp>/mutation-receipts",
      contextOutputFile: "<tmp>/mutation-triage-context/context.json",
    }),
    output: "artifact-name=mutation-triage-context-101-2\n",
  });
  assert.deepEqual(await stage("mutation-merge-payload", RUN_ENV), {
    text: pretty({
      headSha: "abc",
      workflowRunUrl: "https://github.test/o/r/actions/runs/101",
      generationFile: "<tmp>/mutation-partitions/generation-chain.v1.json",
      receiptsDir: "<tmp>/mutation-receipts",
      triageOutputsDir: "<tmp>/mutation-triage-outputs",
      model: "m",
      reportOutputFile: "<tmp>/mutation-report/mutation-report-101-2.v1.json",
      summaryOutputFile: "<tmp>/mutation-summary.md",
    }),
    output:
      "report-file=<tmp>/mutation-report/mutation-report-101-2.v1.json\nsummary-file=<tmp>/mutation-summary.md\nreport-dir=<tmp>/mutation-report\n",
  });
});

test("checks-outcome-payload omits unset checks and reads a blank one as skipped", async () => {
  const { text } = await stage("checks-outcome-payload", {
    DETECT: "success",
    TYPOS: "",
    POLICY_RATCHETS: "",
    MANAGED_FILES_GUARD: "",
    ZIZMOR: "failure",
    BIOME: "success",
    DOTNET_FORMAT: "",
  });
  assert.equal(
    text,
    JSON.stringify({
      configPath: "automation.json",
      outcomes: {
        "change-detection": "success",
        typos: "skipped",
        "policy-ratchets": "skipped",
        "managed-files-guard": "skipped",
        zizmor: "failure",
        biome: "success",
        "dotnet-format": "skipped",
      },
    }),
  );
});

test("checks-outcome-payload maps every check in a fixed order", async () => {
  const names =
    "DETECT CONFIGURATION COMMENT_LINT TYPOS GITLEAKS EDITORCONFIG MARKDOWN SHELLCHECK ACTIONLINT EXEC_BIT MACHINE_SPECIFIC_PATHS EOL_RENORMALIZE COMMENT_HYGIENE LYCHEE_OFFLINE CHECK_JSONSCHEMA MAX_FILE_LINES POLICY_RATCHETS OSV_SCANNER MANAGED_FILES_GUARD ZIZMOR_CONFIG ZIZMOR ACTIONS_LOCK RUNNER_ROLES BIOME RUFF KNIP AST_GREP GOLANGCI TY HADOLINT YAMLLINT TOMBI TSC PYRIGHT SHFMT PSSCRIPTANALYZER DOTNET_FORMAT".split(
      " ",
    );
  const { text } = await stage(
    "checks-outcome-payload",
    Object.fromEntries(names.map((name) => [name, `was-${name}`])),
  );
  assert.deepEqual(
    Object.entries(JSON.parse(text).outcomes),
    names.map((name) => [
      name === "DETECT" ? "change-detection" : name.toLowerCase().replaceAll("_", "-"),
      `was-${name}`,
    ]),
  );
});

test("checks-outcome-payload reads the steps, prefers a variable, and names a check that judged no code", async () => {
  const stageOutcomes = async (env) =>
    JSON.parse((await stage("checks-outcome-payload", env)).text).outcomes;
  const steps = {
    comment_lint: { outcome: "failure", outputs: { judged: "false" } },
    eol_renormalize: { outcome: "failure", outputs: { judged: "true" } },
    tsc: { outcome: "skipped", outputs: {} },
    zizmor: { outcome: "failure", outputs: {} },
  };
  const outcomes = await stageOutcomes({
    STEPS: JSON.stringify(steps),
    ZIZMOR: "skipped",
  });
  assert.deepEqual(outcomes, {
    "comment-lint": "not-judged",
    "eol-renormalize": "failure",
    zizmor: "skipped",
    tsc: "skipped",
  });
});

test("cleanup eval payloads share their fields and add one of their own", async () => {
  const outDir = makeTemporaryDirectory("stage-eval-out-");
  fs.writeFileSync(path.join(outDir, "out.json"), "{}");
  const simplify = await stage("simplify-eval-payload", {
    OUT_DIR: outDir,
    OUT_ARTIFACT: "out.json",
    PATCH_ARTIFACT: "patch",
    HEAD_SHA: "abc",
    PR_NUMBER: "7",
  });
  assert.equal(
    simplify.text,
    JSON.stringify({
      mode: "evaluate-result",
      structuredOutputFile: path.join(outDir, "out.json"),
      hasPatchArtifact: true,
      headSha: "abc",
      baseBranch: "main",
      prBodyFile: "",
      stickyCommentFile: "",
      prNumber: 7,
    }),
  );
  const tidy = await stage("tidy-eval-payload", {
    OUT_DIR: outDir,
    OUT_ARTIFACT: "missing.json",
    BASE_BRANCH: "trunk",
    ADVISORY_CLONES_COUNT: "not a number",
    PR_BODY_FILE: "body.md",
    STICKY_COMMENT_FILE: "sticky.md",
  });
  assert.equal(
    tidy.text,
    JSON.stringify({
      mode: "evaluate-result",
      structuredOutputFile: "",
      hasPatchArtifact: false,
      headSha: "",
      baseBranch: "trunk",
      advisoryCloneCount: 0,
      prBodyFile: "body.md",
      stickyCommentFile: "sticky.md",
    }),
  );
  const bare = await stage("simplify-eval-payload", {});
  assert.equal(Object.hasOwn(JSON.parse(bare.text), "prNumber"), false);
});

test("pr-verdict-comment-payload tolerates missing finding and reason fields", async () => {
  const { text } = await stage("pr-verdict-comment-payload", {
    REDUCED_JSON: JSON.stringify({
      codeProvenance: "carried-forward:abc",
      failureReasons: Array.from({ length: 21 }, (_, i) => `r${i}`),
      holdReasons: null,
      findingsSummary: [
        null,
        { path: "a.ts", message: "one" },
        {
          severity: "high",
          path: "b.ts",
          line: 4,
          message: "two",
          action: "do",
        },
      ],
      codeFindingsCount: 5,
    }),
    OVERLAP_FINDINGS_JSON: '{"matches":[{"overlappingFiles":["a.ts"]}]}',
  });
  const payload = JSON.parse(text);
  assert.equal(
    payload.summary,
    "code=fail (carried-forward) | security=fail | spec=hold | risk=unknown(0) | partitions=1(full)",
  );
  assert.deepEqual(payload.detailsBody.split("\n").slice(19), [
    "- Failure: r19",
    "- (cut) 1 more not shown.",
    "- Overlap with PR #?: a.ts",
    "- [info] :0 ",
    "- [info] a.ts:0 one",
    "- [high] b.ts:4 two; *Fix:* do",
    "- (cut) 2 more finding(s) not shown.",
  ]);
});
