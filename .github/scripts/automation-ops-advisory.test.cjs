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
      advisoryReasons: [
        "spec-verify failed criteria check (advisory: does not block)",
      ],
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
        advisoryReasons: [
          "spec-verify failed criteria check (advisory: does not block)",
        ],
        findingsSummary: [],
      }),
      HEAD_SHA: "abcdef123456",
      COMMENT_PAYLOAD: payloadFile,
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.outcome, "pass");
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
  assert.deepEqual(summaryOf("codex-fallback", ""), [
    "code=pass (Codex)",
    "security=pass",
  ]);
  assert.deepEqual(summaryOf("", "codex-fallback"), [
    "code=pass",
    "security=pass (Codex)",
  ]);
  assert.deepEqual(summaryOf("degraded-deterministic", undefined), [
    "code=pass",
    "security=pass",
  ]);
});
