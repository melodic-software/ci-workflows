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

async function stageOutcomes(steps, computed = {}, env = {}) {
  const { text } = await stage("checks-outcome-payload", {
    ...env,
    STEPS: JSON.stringify(steps),
    COMPUTED_OUTCOMES: Object.entries(computed)
      .map((entry) => entry.join("="))
      .join("\n"),
  });
  return JSON.parse(text);
}

test("checks-outcome-payload omits absent checks and reads a blank one as skipped", async () => {
  assert.deepEqual(
    await stageOutcomes(
      { detect: { outcome: "success" }, zizmor: { outcome: "failure" }, trace: { outcome: "x" } },
      { biome: "success", knip: "" },
    ),
    {
      configPath: "automation.json",
      outcomes: {
        "change-detection": "success",
        zizmor: "failure",
        biome: "success",
        knip: "skipped",
      },
    },
  );
});

test("checks-outcome-payload reads the steps, prefers a computed outcome, and names a check that judged no code", async () => {
  const { outcomes } = await stageOutcomes(
    {
      comment_lint: { outcome: "failure", outputs: { judged: "false" } },
      eol_renormalize: { outcome: "failure", outputs: { judged: "true" } },
      tsc: { outcome: "skipped", outputs: {} },
      workflow_policies: { outcome: "failure", outputs: {} },
    },
    { "workflow-policies": "skipped" },
  );
  assert.deepEqual(outcomes, {
    "comment-lint": "not-judged",
    "eol-renormalize": "failure",
    "workflow-policies": "skipped",
    tsc: "skipped",
  });
});

test("an inherited variable named after a check does not replace its outcome", async () => {
  const { outcomes } = await stageOutcomes(
    { tsc: { outcome: "failure" }, static_analysis: { outcome: "failure" } },
    { biome: "failure" },
    { TSC: "success", BIOME: "success" },
  );
  assert.deepEqual(outcomes, { biome: "failure", tsc: "failure" });
});

test("a computed outcome of an unknown check stops the staging", async () => {
  await assert.rejects(stageOutcomes({}, { BIOME: "failure" }), /unknown checks.*: BIOME\. Fix: /u);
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
      prBodyFile: "body.md",
      stickyCommentFile: "sticky.md",
    }),
  );
  const bare = await stage("simplify-eval-payload", {});
  assert.equal(Object.hasOwn(JSON.parse(bare.text), "prNumber"), false);
  const skipped = await stage("tidy-eval-payload", { ADVISORY_CLONES_COUNT: "" });
  assert.equal(Object.hasOwn(JSON.parse(skipped.text), "advisoryCloneCount"), false);
  const clean = await stage("tidy-eval-payload", { ADVISORY_CLONES_COUNT: "0" });
  assert.equal(JSON.parse(clean.text).advisoryCloneCount, 0);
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
