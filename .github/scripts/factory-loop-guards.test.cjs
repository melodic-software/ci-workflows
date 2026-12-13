"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function parseKeyValueFile(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

test("_agent-leg.yml records base-sha after checkout and exports both local agent commits and uncommitted edits without .factory-context", () => {
  const { doc } = readWorkflow("_agent-leg.yml");
  const steps = doc.jobs["run-agent-leg"].steps;
  const checkoutIdx = steps.findIndex(
    (s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"),
  );
  const baseShaIdx = steps.findIndex((s) => s.id === "base-sha");
  const exportIdx = steps.findIndex((s) => s.id === "export-patch");
  assert.ok(checkoutIdx >= 0 && baseShaIdx === checkoutIdx + 1);
  assert.ok(exportIdx > baseShaIdx);

  const baseShaStep = steps[baseShaIdx];
  const exportStep = steps[exportIdx];
  assert.equal(exportStep.env?.BASE_SHA, `\${{ steps.base-sha.outputs.sha }}`);

  const tmpDir = makeTemporaryDirectory("agent-leg-patch-");
  const repoDir = path.join(tmpDir, "repo");
  const runnerTemp = path.join(tmpDir, "runner-temp");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runnerTemp, { recursive: true });
  const gitConfig = path.join(tmpDir, "gitconfig");
  fs.writeFileSync(gitConfig, "", "utf8");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  execFileSync("git", ["init", "-q"], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, "committed.txt"), "v1\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "unstaged.txt"), "a1\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "base"], {
    cwd: repoDir,
    env: gitEnv,
  });

  const baseOut = path.join(tmpDir, "base-sha.out");
  fs.writeFileSync(baseOut, "", "utf8");
  const baseRes = spawnSync("bash", ["-c", baseShaStep.run], {
    cwd: repoDir,
    encoding: "utf8",
    env: { ...gitEnv, GITHUB_OUTPUT: baseOut },
  });
  assert.equal(baseRes.status, 0, baseRes.stderr);
  const baseSha = parseKeyValueFile(baseOut).sha;
  assert.match(baseSha, /^[0-9a-f]{40}$/u);

  fs.mkdirSync(path.join(repoDir, ".factory-context"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory-context", "context.json"),
    '{"secret":"never-export"}\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "committed.txt"),
    "v2-from-commit\n",
    "utf8",
  );
  execFileSync("git", ["add", "-A"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "agent local commit"], {
    cwd: repoDir,
    env: gitEnv,
  });

  const cleanCommitOut = path.join(tmpDir, "export-clean-commit.out");
  fs.writeFileSync(cleanCommitOut, "", "utf8");
  const cleanCommitRes = spawnSync("bash", ["-c", exportStep.run], {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...gitEnv,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: cleanCommitOut,
      LANE: "work-resolve",
      LEG_ID: "api-key",
      RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
    },
  });
  assert.equal(cleanCommitRes.status, 0, cleanCommitRes.stderr);
  const cleanOutputs = parseKeyValueFile(cleanCommitOut);
  assert.ok(cleanOutputs["artifact-path"]);
  const cleanPatch = fs.readFileSync(cleanOutputs["artifact-path"], "utf8");
  assert.match(cleanPatch, /v2-from-commit/u);
  assert.doesNotMatch(cleanPatch, /\.factory-context/u);

  fs.writeFileSync(
    path.join(repoDir, "unstaged.txt"),
    "a2-uncommitted\n",
    "utf8",
  );
  fs.mkdirSync(path.join(repoDir, ".factory-context"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory-context", "context.json"),
    '{"recreated":true}\n',
    "utf8",
  );
  const combinedOut = path.join(tmpDir, "export-combined.out");
  fs.writeFileSync(combinedOut, "", "utf8");
  const combinedRes = spawnSync("bash", ["-c", exportStep.run], {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...gitEnv,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: combinedOut,
      LANE: "work-resolve",
      LEG_ID: "api-key",
      RUN_ATTEMPT: "2",
      BASE_SHA: baseSha,
    },
  });
  assert.equal(combinedRes.status, 0, combinedRes.stderr);
  const combinedOutputs = parseKeyValueFile(combinedOut);
  const combinedPatch = fs.readFileSync(
    combinedOutputs["artifact-path"],
    "utf8",
  );
  assert.match(combinedPatch, /v2-from-commit/u);
  assert.match(combinedPatch, /a2-uncommitted/u);
  assert.doesNotMatch(combinedPatch, /\.factory-context/u);

  const verifyDir = path.join(tmpDir, "verify");
  execFileSync("git", ["clone", "-q", repoDir, verifyDir], { env: gitEnv });
  execFileSync("git", ["checkout", "-q", baseSha], {
    cwd: verifyDir,
    env: gitEnv,
  });
  execFileSync("git", ["apply", "--check", combinedOutputs["artifact-path"]], {
    cwd: verifyDir,
    env: gitEnv,
  });

  const fallbackOut = path.join(tmpDir, "export-fallback.out");
  fs.writeFileSync(fallbackOut, "", "utf8");
  const fallbackRes = spawnSync("bash", ["-c", exportStep.run], {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...gitEnv,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: fallbackOut,
      LANE: "work-resolve",
      LEG_ID: "api-key",
      RUN_ATTEMPT: "3",
      BASE_SHA: "",
    },
  });
  assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
  const fallbackOutputs = parseKeyValueFile(fallbackOut);
  const fallbackPatch = fs.readFileSync(
    fallbackOutputs["artifact-path"],
    "utf8",
  );
  assert.match(fallbackPatch, /a2-uncommitted/u);
  assert.doesNotMatch(fallbackPatch, /v2-from-commit/u);
});

test("factory-pr-pipeline-unblock escalates max-turns immediately with round marker and caps push-failed at 2 per head SHA", async (t) => {
  const { doc } = readWorkflow("factory-pr-pipeline-unblock.yml");
  const steps = doc.jobs["publish-unblock"].steps;
  const stageStep = steps.find((s) => s.id === "stage-publish");
  const publishStep = steps.find((s) => s.id === "publish");
  assert.match(
    String(stageStep.env?.FAILURE_CLASS || ""),
    /needs\.unblock-pr\.outputs\.failure-class/u,
  );
  assert.equal(
    stageStep.env?.AGENT_OUTCOME,
    `\${{ needs.unblock-pr.outputs.outcome }}`,
  );
  assert.equal(
    publishStep.env?.PUSH_FAILURE_MARKER,
    `\${{ steps.stage-publish.outputs.push-failure-marker }}`,
  );

  const {
    evaluateUnblockEligibility,
    formatUnblockRoundMarker,
    renderUnblockStickyComment,
  } = await import(
    pathToFileURL(path.join(REPO_ROOT, "packages/factory-core/src/index.mjs"))
      .href
  );

  const headA = "a".repeat(40);
  const marker1A = formatUnblockRoundMarker({ round: 1, headSha: headA });

  async function runCycle(envOverrides, existingComments = []) {
    const tmpDir = makeTemporaryDirectory("unblock-loop-guard-");
    const commentPayloadPath = path.join(tmpDir, "comment-payload.json");
    const commentOutPath = path.join(tmpDir, "comment.md");
    const summaryPayloadPath = path.join(tmpDir, "summary-payload.json");
    const created = [];
    const updated = [];
    const labels = [];
    const github = {
      paginate: async () => existingComments,
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (req) => created.push(req),
          updateComment: async (req) => updated.push(req),
          addLabels: async (req) => labels.push(req),
        },
      },
    };
    const stageOutputs = {};
    await runFactoryScriptStep(stageStep, {
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          stageOutputs[k] = String(v);
        },
      },
      env: {
        PR_NUMBER: "77",
        ELIGIBLE: "true",
        EVAL_STATUS: "eligible",
        SHOULD_ESCALATE: "false",
        ROUND: "1",
        MAX_ROUNDS: "3",
        REASON: "admitted for unblock round 1 of 3",
        MARKER: marker1A,
        ARTIFACT_NAME: "",
        PATCH_NAME: "",
        FAILURE_CLASS: "",
        AGENT_OUTCOME: "success",
        OUTPUT_DIR: tmpDir,
        MINT_OUTCOME: "skipped",
        PUSHED: "",
        PUSH_REJECTED_REASON: "",
        PUSH_OUTCOME: "skipped",
        NEW_HEAD_SHA: "",
        OLD_HEAD_SHA: headA,
        RESOLVED_THREAD_COUNT: "0",
        COMMENT_PAYLOAD: commentPayloadPath,
        COMMENT_OUT: commentOutPath,
        SUMMARY_PAYLOAD: summaryPayloadPath,
        ...envOverrides,
      },
    });
    const commentPayload = JSON.parse(
      fs.readFileSync(commentPayloadPath, "utf8"),
    );
    fs.writeFileSync(
      commentOutPath,
      renderUnblockStickyComment(commentPayload),
      "utf8",
    );
    const publishOutputs = {};
    await runFactoryScriptStep(publishStep, {
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          publishOutputs[k] = String(v);
        },
      },
      env: {
        PR_NUMBER: "77",
        UNBLOCK_STATUS: stageOutputs["unblock-status"],
        UNBLOCK_SUMMARY: stageOutputs["unblock-summary"],
        ROUND: "1",
        MAX_ROUNDS: "3",
        MARKER: stageOutputs["round-marker"],
        PUSH_FAILURE_MARKER: stageOutputs["push-failure-marker"],
        SHOULD_POST: stageOutputs["should-post"],
        EXISTING_COMMENT_ID: stageOutputs["existing-comment-id"],
        NEEDS_HUMAN_LABEL: stageOutputs["needs-human-label"],
        COMMENT_OUT: commentOutPath,
      },
    });
    const body = updated[0]?.body ?? created[0]?.body ?? "";
    return { stageOutputs, publishOutputs, body, labels };
  }

  const maxTurnsRes = await runCycle({
    FAILURE_CLASS: "max-turns",
    AGENT_OUTCOME: "failure",
  });
  assert.equal(maxTurnsRes.stageOutputs["unblock-status"], "needs-human");
  assert.equal(maxTurnsRes.stageOutputs["round-marker"], marker1A);
  assert.equal(maxTurnsRes.stageOutputs["needs-human-label"], "true");
  assert.equal(maxTurnsRes.labels.length, 1);
  assert.deepEqual(maxTurnsRes.labels[0].labels, ["needs-human"]);
  assert.ok(maxTurnsRes.body.includes(marker1A));
  assert.match(maxTurnsRes.body, /max-turns/u);

  const afterMaxTurns = evaluateUnblockEligibility({
    unblockEnabled: true,
    headSha: headA,
    prState: "OPEN",
    ciStatusFailed: true,
    comments: [
      {
        user: { login: "github-actions[bot]", type: "Bot" },
        body: maxTurnsRes.body,
      },
    ],
  });
  assert.equal(afterMaxTurns.status, "already-attempted-head");
  assert.equal(afterMaxTurns.eligible, false);

  const legFailedRes = await runCycle({
    FAILURE_CLASS: "timeout",
    AGENT_OUTCOME: "failure",
  });
  assert.equal(
    legFailedRes.stageOutputs["unblock-status"],
    "agent-failed",
    "a failed unblock leg with no artifact must not be reported as no-changes",
  );
  assert.match(legFailedRes.stageOutputs["unblock-summary"], /timeout/u);
  assert.equal(
    legFailedRes.stageOutputs["round-marker"],
    "",
    "a failed leg leaves out the round marker so the head gets a bounded retry",
  );
  assert.equal(
    legFailedRes.stageOutputs["push-failure-marker"],
    `<!-- factory-unblock-push-failures: 1 head=${headA} -->`,
  );
  assert.equal(legFailedRes.stageOutputs["needs-human-label"], "false");
  assert.equal(legFailedRes.labels.length, 0);

  const retryAfterLegFailure = evaluateUnblockEligibility({
    unblockEnabled: true,
    headSha: headA,
    prState: "OPEN",
    ciStatusFailed: true,
    comments: [
      {
        user: { login: "github-actions[bot]", type: "Bot" },
        body: legFailedRes.body,
      },
    ],
  });
  assert.equal(
    retryAfterLegFailure.eligible,
    true,
    "one failed leg must not use up the head",
  );

  const legFailed2 = await runCycle(
    { FAILURE_CLASS: "timeout", AGENT_OUTCOME: "failure" },
    [
      {
        id: 43,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: legFailedRes.body,
      },
    ],
  );
  assert.equal(
    legFailed2.stageOutputs["unblock-status"],
    "needs-human",
    "a second failed leg on the same head escalates to needs-human",
  );
  assert.equal(legFailed2.stageOutputs["round-marker"], marker1A);
  assert.equal(
    legFailed2.stageOutputs["push-failure-marker"],
    `<!-- factory-unblock-push-failures: 2 head=${headA} -->`,
  );
  assert.equal(legFailed2.stageOutputs["needs-human-label"], "true");
  assert.deepEqual(legFailed2.labels[0]?.labels, ["needs-human"]);

  const noChangesRes = await runCycle({ AGENT_OUTCOME: "success" });
  assert.equal(noChangesRes.stageOutputs["unblock-status"], "no-changes");

  await t.test("the stage step reads the unblock leg job result", () => {
    assert.equal(stageStep.env?.LEG_RESULT, `\${{ needs.unblock-pr.result }}`);
  });

  for (const legResult of ["failure", "cancelled"]) {
    await t.test(
      `a leg job that ended ${legResult} with no outcome retries once`,
      async () => {
        const first = await runCycle({
          AGENT_OUTCOME: "",
          LEG_RESULT: legResult,
        });
        assert.equal(first.stageOutputs["unblock-status"], "agent-failed");
        assert.equal(
          first.stageOutputs["round-marker"],
          "",
          "a failed leg leaves out the round marker so the head gets a bounded retry",
        );
        assert.equal(
          first.stageOutputs["push-failure-marker"],
          `<!-- factory-unblock-push-failures: 1 head=${headA} -->`,
        );
        assert.equal(first.stageOutputs["needs-human-label"], "false");

        const second = await runCycle(
          { AGENT_OUTCOME: "", LEG_RESULT: legResult },
          [
            {
              id: 44,
              user: { login: "github-actions[bot]", type: "Bot" },
              body: first.body,
            },
          ],
        );
        assert.equal(second.stageOutputs["unblock-status"], "needs-human");
        assert.equal(second.stageOutputs["round-marker"], marker1A);
        assert.deepEqual(second.labels[0]?.labels, ["needs-human"]);
      },
    );
  }

  for (const legResult of ["skipped", "success"]) {
    await t.test(
      `a leg job that ended ${legResult} with no outcome does not retry`,
      async () => {
        const res = await runCycle({
          AGENT_OUTCOME: "",
          LEG_RESULT: legResult,
        });
        assert.equal(res.stageOutputs["unblock-status"], "no-changes");
        assert.equal(res.stageOutputs["round-marker"], marker1A);
        assert.equal(res.stageOutputs["push-failure-marker"], "");
      },
    );
  }

  await t.test(
    "a successful winning leg is not failed by an earlier leg job's failure",
    async () => {
      const res = await runCycle({
        AGENT_OUTCOME: "success",
        LEG_RESULT: "failure",
      });
      assert.equal(res.stageOutputs["unblock-status"], "no-changes");
      assert.equal(res.stageOutputs["round-marker"], marker1A);
      assert.equal(res.stageOutputs["push-failure-marker"], "");
    },
  );

  const pushFail1 = await runCycle(
    {
      PATCH_NAME: "fix.patch",
      MINT_OUTCOME: "failure",
      PUSH_OUTCOME: "skipped",
      PUSHED: "",
    },
    [
      {
        id: 1,
        user: { login: "spoof-user", type: "User" },
        body: `<!-- factory-unblock-push-failures: 5 head=${headA} -->`,
      },
    ],
  );
  assert.equal(pushFail1.stageOutputs["unblock-status"], "push-failed");
  assert.equal(pushFail1.stageOutputs["round-marker"], "");
  assert.equal(
    pushFail1.stageOutputs["push-failure-marker"],
    `<!-- factory-unblock-push-failures: 1 head=${headA} -->`,
  );
  assert.equal(pushFail1.labels.length, 0);
  assert.ok(
    pushFail1.body.includes(
      `<!-- factory-unblock-push-failures: 1 head=${headA} -->`,
    ),
  );

  const retryAfterFirst = evaluateUnblockEligibility({
    unblockEnabled: true,
    headSha: headA,
    prState: "OPEN",
    ciStatusFailed: true,
    comments: [
      {
        user: { login: "github-actions[bot]", type: "Bot" },
        body: pushFail1.body,
      },
    ],
  });
  assert.equal(retryAfterFirst.status, "eligible");
  assert.equal(retryAfterFirst.eligible, true);

  const pushFail2 = await runCycle(
    {
      PATCH_NAME: "fix.patch",
      MINT_OUTCOME: "failure",
      PUSH_OUTCOME: "skipped",
      PUSHED: "",
    },
    [
      {
        id: 42,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: pushFail1.body,
      },
    ],
  );
  assert.equal(pushFail2.stageOutputs["unblock-status"], "needs-human");
  assert.equal(pushFail2.stageOutputs["round-marker"], marker1A);
  assert.equal(
    pushFail2.stageOutputs["push-failure-marker"],
    `<!-- factory-unblock-push-failures: 2 head=${headA} -->`,
  );
  assert.equal(pushFail2.stageOutputs["needs-human-label"], "true");
  assert.equal(pushFail2.labels.length, 1);
  assert.deepEqual(pushFail2.labels[0].labels, ["needs-human"]);
  assert.ok(pushFail2.body.includes(marker1A));
  assert.ok(
    pushFail2.body.includes(
      `<!-- factory-unblock-push-failures: 2 head=${headA} -->`,
    ),
  );

  const afterCap = evaluateUnblockEligibility({
    unblockEnabled: true,
    headSha: headA,
    prState: "OPEN",
    ciStatusFailed: true,
    comments: [
      {
        user: { login: "github-actions[bot]", type: "Bot" },
        body: pushFail2.body,
      },
    ],
  });
  assert.equal(afterCap.eligible, false);

  const outputDir = fs.mkdtempSync(
    path.join(require("node:os").tmpdir(), "unblock-rej-"),
  );
  try {
    const artifactName = "unblock.json";
    fs.writeFileSync(
      path.join(outputDir, artifactName),
      JSON.stringify({
        status: "fixed",
        summary: "Escaped table pipe",
        verification_passed: false,
        escalation_reason: "markdownlint-cli2 unavailable in sandbox",
      }),
      "utf8",
    );
    const rejected = await runCycle({
      OUTPUT_DIR: outputDir,
      ARTIFACT_NAME: artifactName,
      PATCH_NAME: "fix.patch",
      MINT_OUTCOME: "success",
      PUSH_OUTCOME: "success",
      PUSHED: "false",
      PUSH_REJECTED_REASON:
        "unverified fix: structured output reported verification_passed=false",
    });
    assert.equal(rejected.stageOutputs["unblock-status"], "needs-human");
    assert.equal(rejected.stageOutputs["round-marker"], "");
    assert.equal(rejected.stageOutputs["needs-human-label"], "true");
    assert.equal(rejected.labels.length, 1);
    assert.deepEqual(rejected.labels[0].labels, ["needs-human"]);
    assert.match(rejected.body, /verification_passed=false/u);
    assert.match(rejected.body, /markdownlint-cli2 unavailable in sandbox/u);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});
