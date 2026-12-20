"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

function b64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

test("unblock:deterministic-fix applies allowScripts pin sync via createCommitOnBranch with zero LLM tokens", async () => {
  const { dispatchAutomationScript } = await loadEsm(
    "../actions/run-automation-script/dispatch.mjs",
  );
  const { computeUnblockResolution, stageUnblockPublish } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const headSha = "1".repeat(40);
  const newSha = "9".repeat(40);
  const tmpDir = makeTemporaryDirectory("unblock-det-pin-");
  try {
    const payloadFile = path.join(tmpDir, "eval.json");
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        prNumber: 22689,
        authorLogin: "dependabot[bot]",
        isCrossRepository: false,
        headRef: "dependabot/npm_and_yarn/npm-platform-abc",
        baseRef: "main",
        headSha,
        failingChecks: [{ name: "Check Catalog", conclusion: "failure" }],
        unresolvedThreadCount: 0,
      }),
      "utf8",
    );
    const pkgBefore = `${JSON.stringify(
      {
        name: "ci",
        devDependencies: { "@anthropic-ai/claude-code": "2.1.353" },
        allowScripts: { "@anthropic-ai/claude-code@2.1.352": true },
      },
      null,
      2,
    )}\n`;
    const lockText = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/@anthropic-ai/claude-code": { version: "2.1.353" },
      },
    });
    let gqlCall = null;
    const outputs = {};
    await dispatchAutomationScript("unblock:deterministic-fix", {
      github: {
        rest: {
          pulls: {
            listFiles: async () => ({
              data: [
                { filename: "package.json" },
                { filename: "package-lock.json" },
              ],
            }),
          },
          repos: {
            getContent: async ({ path: filePath }) => {
              if (filePath === "package.json") {
                return {
                  data: {
                    type: "file",
                    encoding: "base64",
                    content: b64(pkgBefore),
                  },
                };
              }
              if (filePath === "package-lock.json") {
                return {
                  data: {
                    type: "file",
                    encoding: "base64",
                    content: b64(lockText),
                  },
                };
              }
              throw Object.assign(new Error("Not Found"), { status: 404 });
            },
          },
        },
        graphql: async (mutation, variables) => {
          gqlCall = { mutation, variables };
          return { createCommitOnBranch: { commit: { oid: newSha } } };
        },
      },
      context: {
        repo: { owner: "melodic-software", repo: "claude-code-plugins" },
      },
      core: {
        info() {},
        warning() {},
        setOutput(k, v) {
          outputs[k] = String(v);
        },
      },
      env: { EVAL_PAYLOAD_FILE: payloadFile },
    });

    assert.equal(outputs["deterministic-fix-outcome"], "applied");
    assert.equal(outputs["deterministic-fix-verdict"], "exit-synced");
    assert.equal(outputs["deterministic-fix-commit-sha"], newSha);
    assert.match(outputs["deterministic-fix-message"], /allowScripts pin/u);
    assert.ok(gqlCall);
    assert.equal(gqlCall.variables.input.expectedHeadOid, headSha);
    assert.equal(
      gqlCall.variables.input.message.headline,
      "chore(deps): sync allowScripts pin for @anthropic-ai/claude-code@2.1.353",
    );

    const resolved = computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      deterministicFixVerdict: outputs["deterministic-fix-verdict"],
    });
    assert.deepEqual(resolved, {
      eligible: false,
      evalStatus: "unblocked",
      shouldEscalate: false,
    });

    const commentPayload = path.join(tmpDir, "comment.json");
    const summaryPayload = path.join(tmpDir, "summary.json");
    const stageOutputs = {};
    await stageUnblockPublish({
      github: { paginate: async () => [], rest: { issues: {} } },
      context: {
        repo: { owner: "melodic-software", repo: "claude-code-plugins" },
      },
      core: {
        info() {},
        setOutput(k, v) {
          stageOutputs[k] = String(v);
        },
      },
      env: {
        PR_NUMBER: "22689",
        ELIGIBLE: "false",
        EVAL_STATUS: "unblocked",
        ROUND: "1",
        MAX_ROUNDS: "3",
        OLD_HEAD_SHA: headSha,
        STALE_BASE_VERDICT: "exit-synced",
        STALE_BASE_COMMIT_SHA: newSha,
        STALE_BASE_MESSAGE: outputs["deterministic-fix-message"],
        COMMENT_PAYLOAD: commentPayload,
        COMMENT_OUT: path.join(tmpDir, "comment.md"),
        SUMMARY_PAYLOAD: summaryPayload,
      },
    });
    assert.equal(stageOutputs["unblock-status"], "unblocked");
    assert.equal(stageOutputs["should-post"], "false");
    assert.match(stageOutputs["unblock-summary"], /allowScripts pin/u);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("unblock:deterministic-fix skips non-Dependabot PRs and wires cleanly in unblock-pull-request.yml", async () => {
  const { applyDeterministicDependabotFix } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const tmpDir = makeTemporaryDirectory("unblock-det-skip-");
  try {
    const payloadFile = path.join(tmpDir, "eval.json");
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        prNumber: 100,
        authorLogin: "kyle-sexton",
        isCrossRepository: false,
        headRef: "feat/demo",
        baseRef: "main",
        headSha: "1".repeat(40),
        failingChecks: [{ name: "CI", conclusion: "failure" }],
        unresolvedThreadCount: 0,
      }),
      "utf8",
    );
    const outputs = {};
    await applyDeterministicDependabotFix({
      github: {},
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        warning() {},
        setOutput(k, v) {
          outputs[k] = String(v);
        },
      },
      env: { EVAL_PAYLOAD_FILE: payloadFile },
    });
    assert.equal(outputs["deterministic-fix-outcome"], "skipped");
    assert.equal(outputs["deterministic-fix-verdict"], "proceed-to-agent");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const wfDoc = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  );
  const steps = wfDoc.jobs["resolve-unblock"].steps;
  const detStep = steps.find(({ id }) => id === "deterministic-fix");
  assert.ok(detStep, "deterministic-fix step exists in resolve-unblock");
  assert.equal(detStep.with.script, "unblock:deterministic-fix");
});
