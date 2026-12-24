"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("publishPrVerdict posts an advisory spec failure without failing the check, and still fails a blocking one", async () => {
  const { publishPrVerdict } = await loadEsm("automation-pr-review-ops.mjs");
  const dir = makeTemporaryDirectory("publish-verdict-advisory-");
  const commentOut = path.join(dir, "comment.md");
  fs.writeFileSync(commentOut, "verdict body", "utf8");
  const run = async (reduced) => {
    const created = [];
    const failed = [];
    await publishPrVerdict({
      github: {
        paginate: async () => [],
        rest: {
          issues: {
            listComments: () => {},
            createComment: async (args) => created.push(args),
            updateComment: async () => {},
          },
        },
      },
      context: { repo: { owner: "o", repo: "r" }, payload: {} },
      core: {
        setOutput: () => {},
        exportVariable: () => {},
        info: () => {},
        warning: () => {},
        setFailed: (message) => failed.push(message),
      },
      env: {
        REDUCED_JSON: JSON.stringify(reduced),
        CTX_RESULT: "success",
        PR_NUMBER: "7",
        COMMENT_OUT: commentOut,
        COMMENTS_FILE: "",
        HEAD_SHA: "a".repeat(40),
      },
    });
    return { created, failed };
  };
  try {
    const advisory = await run({
      codeVerdict: "skip",
      securityVerdict: "skip",
      specStatus: "fail",
      pipelineOutcome: "pass",
      shouldSetFailed: false,
      failureReasons: [],
      holdReasons: [],
      advisoryReasons: ["spec-verify failed criteria check (advisory: does not block)"],
    });
    assert.equal(advisory.created.length, 1);
    assert.deepEqual(advisory.failed, []);

    const blocking = await run({
      codeVerdict: "skip",
      securityVerdict: "skip",
      specStatus: "fail",
      pipelineOutcome: "fail",
      shouldSetFailed: true,
      failureReasons: ["spec-verify failed criteria check"],
      holdReasons: [],
      advisoryReasons: [],
    });
    assert.equal(blocking.created.length, 1);
    assert.equal(blocking.failed.length, 1);
    assert.match(blocking.failed[0], /spec-verify failed criteria check/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pr-verdict-comment-payload lists advisory spec reasons in the comment details", async () => {
  const { runPrPayloadAction } = await loadEsm("stage-pr-payloads.mjs");
  const dir = makeTemporaryDirectory("comment-advisory-");
  const payloadFile = path.join(dir, "comment-payload.json");
  try {
    runPrPayloadAction("pr-verdict-comment-payload", {
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "fail",
        failureReasons: [],
        holdReasons: [],
        degradedReasons: [],
        advisoryReasons: ["spec-verify failed criteria check (advisory: does not block)"],
        findingsSummary: [],
      }),
      HEAD_SHA: "abcdef123456",
      COMMENT_PAYLOAD: payloadFile,
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.outcome, "pass");
    assert.equal(payload.heading, "Pull Request Review Passed with Warnings");
    assert.match(payload.summary, /spec=fail/u);
    assert.deepEqual(payload.advisoryReasons, [
      "spec-verify failed criteria check (advisory: does not block)",
    ]);
    assert.match(
      payload.detailsBody,
      /Advisory.*spec-verify failed criteria check \(advisory: does not block\)/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the verdict comment names Codex for each stage that passed on its review", async () => {
  const { runPrPayloadAction } = await loadEsm("stage-pr-payloads.mjs");
  const tmpDir = makeTemporaryDirectory("pr-verdict-reviewer-");
  const payloadFile = path.join(tmpDir, "comment.json");
  const summaryOf = (codeProvenance, securityProvenance) => {
    runPrPayloadAction("pr-verdict-comment-payload", {
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        codeProvenance,
        securityProvenance,
      }),
      COMMENT_PAYLOAD: payloadFile,
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.codeVerdict, "pass");
    assert.equal(payload.securityVerdict, "pass");
    return payload.summary.split(" | ").slice(0, 2);
  };
  assert.deepEqual(summaryOf("codex-fallback", ""), ["code=pass (Codex)", "security=pass"]);
  assert.deepEqual(summaryOf("", "codex-fallback"), ["code=pass", "security=pass (Codex)"]);
  assert.deepEqual(summaryOf("degraded-deterministic", undefined), ["code=pass", "security=pass"]);
});

test("pr-reduce-payload hydrates unarchived archive:false structured output files alongside directories and forwards ARTIFACT_OUT", async () => {
  const { runPrPayloadAction } = await loadEsm("stage-pr-payloads.mjs");
  const dir = makeTemporaryDirectory("hydrate-unarchived-");
  try {
    const artifactsDir = path.join(dir, "review-artifacts");
    const outputsDir = path.join(dir, "structured-outputs");
    const otelDir = path.join(dir, "otel-outputs");
    const contextDir = path.join(dir, "pr-context");
    const reducePayload = path.join(dir, "reduce.json");
    const artifactOut = path.join(dir, "pr-verdict-artifact.md");
    const commentOut = path.join(dir, "pr-verdict-comment.md");
    const summaryFile = path.join(contextDir, "partition-summary.json");

    fs.mkdirSync(path.join(artifactsDir, "automation-pr-context-7-1"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(artifactsDir, "automation-pr-context-7-1", "partition-summary.json"),
      JSON.stringify({
        coverage_mode: "full",
        partitions: [{ id: "01", partitionId: "p01" }],
      }),
    );
    const flatOutputName = "automation-structured-output-code-review-p01-primary-1.json";
    fs.writeFileSync(
      path.join(artifactsDir, flatOutputName),
      JSON.stringify({ verdict: "pass", findings: [] }),
    );

    runPrPayloadAction("pr-reduce-payload", {
      REPOSITORY: "acme/demo",
      PR_NUMBER: "7",
      HEAD_SHA: "a".repeat(40),
      CTX_RESULT: "success",
      STAGE: "all",
      RUN_CODE: "true",
      RUN_SEC: "false",
      RUN_SPEC: "false",
      SPEC_SKIP: "true",
      RUN_ATTEMPT: "1",
      ARTIFACTS_DIR: artifactsDir,
      CONTEXT_ARTIFACT: "automation-pr-context-7-1",
      SUMMARY_FILE: summaryFile,
      OUTPUTS_DIR: outputsDir,
      OTEL_DIR: otelDir,
      COMMENT_OUT: commentOut,
      ARTIFACT_OUT: artifactOut,
      REDUCE_PAYLOAD: reducePayload,
    });

    assert.equal(fs.existsSync(path.join(outputsDir, flatOutputName)), true);
    const staged = JSON.parse(fs.readFileSync(reducePayload, "utf8"));
    assert.equal(staged.commentOutFile, commentOut);
    assert.equal(staged.artifactOutFile, artifactOut);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run-checks.yml disables telemetry KPI rollup summaries on both check jobs", () => {
  const wf = fs.readFileSync(path.join(__dirname, "../workflows/run-checks.yml"), "utf8");
  const matches = wf.match(/"include-rollup":"false","write-summary":"false"/gu);
  assert.equal(matches?.length, 2);
  assert.doesNotMatch(wf, /"include-rollup":"true"/u);
});

test("a clean review of a Dependabot update posts the verdict that its merge waits for", async () => {
  const { publishPrVerdict } = await loadEsm("automation-pr-review-ops.mjs");
  const directory = makeTemporaryDirectory("publish-verdict-dependabot-");
  const commentOut = path.join(directory, "comment.md");
  fs.writeFileSync(commentOut, "verdict body", "utf8");
  const countComments = async (tier) => {
    const created = [];
    await publishPrVerdict({
      github: {
        paginate: async () => [],
        rest: {
          issues: {
            listComments: () => {},
            createComment: async (args) => created.push(args),
          },
        },
      },
      context: { repo: { owner: "o", repo: "r" }, payload: {} },
      core: {
        setOutput: () => {},
        exportVariable: () => {},
        info: () => {},
        warning: () => {},
        setFailed: assert.fail,
      },
      env: {
        REDUCED_JSON: JSON.stringify({
          codeVerdict: "pass",
          securityVerdict: "pass",
          specStatus: "pass",
          pipelineOutcome: "pass",
        }),
        PR_NUMBER: "7",
        COMMENT_OUT: commentOut,
        COMMENTS_FILE: "",
        HEAD_SHA: "a".repeat(40),
        DEPENDABOT_TIER: tier,
      },
    });
    return created.length;
  };
  try {
    assert.equal(await countComments("review-required"), 1);
    assert.equal(await countComments("not-dependabot"), 0);
    assert.equal(await countComments(""), 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
