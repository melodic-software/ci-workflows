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

test("unblock:sync-stale-base and stageUnblockPublish handle merged, already-current, and conflict outcomes cleanly", async () => {
  const { stageUnblockPublish, syncStaleBaseBranch } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const mergedSha = "f".repeat(40);
  const oldSha = "1".repeat(40);
  const baseSha = "2".repeat(40);
  const plan = {
    shouldMerge: true,
    targetBranch: "feat/queue-pr",
    sourceRef: baseSha,
    commitMessage: "chore(unblock): merge main into feat/queue-pr for PR #88",
    conflictAction: "escalate",
    hasAgentWork: true,
  };

  const runSync = async (mergeFn, overridePlan = plan) => {
    const outputs = {};
    await syncStaleBaseBranch({
      github: { rest: { repos: { merge: mergeFn } } },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        setOutput(k, v) {
          outputs[k] = String(v);
        },
      },
      env: {
        STALE_BASE_PLAN_JSON:
          overridePlan === null ? "" : JSON.stringify(overridePlan),
      },
    });
    return outputs;
  };

  assert.deepEqual(await runSync(async () => ({}), null), {
    "stale-base-outcome": "skipped",
    "stale-base-verdict": "proceed-to-agent",
    "stale-base-commit-sha": "",
    "stale-base-message": "",
  });

  assert.deepEqual(
    await runSync(async () => ({}), { shouldMerge: false, reason: "disabled" }),
    {
      "stale-base-outcome": "skipped",
      "stale-base-verdict": "proceed-to-agent",
      "stale-base-commit-sha": "",
      "stale-base-message": "",
    },
  );

  for (const rawInvalidPlan of [
    JSON.stringify({ shouldMerge: "false" }),
    JSON.stringify({ shouldMerge: 1 }),
    "null",
  ]) {
    let mergeCalled = false;
    const out = {};
    await syncStaleBaseBranch({
      github: {
        rest: {
          repos: {
            merge: async () => {
              mergeCalled = true;
              return { status: 201, data: { sha: mergedSha } };
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        setOutput(k, v) {
          out[k] = String(v);
        },
      },
      env: { STALE_BASE_PLAN_JSON: rawInvalidPlan },
    });
    assert.equal(mergeCalled, false);
    assert.equal(out["stale-base-outcome"], "skipped");
    assert.equal(out["stale-base-verdict"], "proceed-to-agent");
  }

  const mergedOutputs = await runSync(async () => ({
    status: 201,
    data: { sha: mergedSha },
  }));
  assert.deepEqual(mergedOutputs, {
    "stale-base-outcome": "merged",
    "stale-base-verdict": "exit-synced",
    "stale-base-commit-sha": mergedSha,
    "stale-base-message": "",
  });

  const currentOutputs = await runSync(async () => ({ status: 204 }));
  assert.equal(currentOutputs["stale-base-outcome"], "already-current");
  assert.equal(currentOutputs["stale-base-verdict"], "proceed-to-agent");

  const conflictOutputs = await runSync(async () => {
    throw Object.assign(new Error("HttpError"), {
      status: 409,
      response: { data: { message: "Merge conflict @ping\n<script>" } },
    });
  });
  assert.equal(conflictOutputs["stale-base-outcome"], "conflict");
  assert.equal(conflictOutputs["stale-base-verdict"], "escalate-conflict");
  assert.match(conflictOutputs["stale-base-message"], /@\u200Bping/u);
  assert.match(conflictOutputs["stale-base-message"], /&lt;script>/u);

  const tmpDir = makeTemporaryDirectory("unblock-stale-publish-");
  try {
    const stageFor = async (envOverrides) => {
      const outputs = {};
      const commentPayload = path.join(tmpDir, "comment.json");
      const summaryPayload = path.join(tmpDir, "summary.json");
      await stageUnblockPublish({
        github: {
          paginate: async () => [],
          rest: { issues: { listComments: async () => ({ data: [] }) } },
        },
        context: { repo: { owner: "acme", repo: "demo" } },
        core: {
          info() {},
          setOutput(k, v) {
            outputs[k] = String(v);
          },
        },
        env: {
          PR_NUMBER: "88",
          ELIGIBLE: "false",
          EVAL_STATUS: "skipped",
          ROUND: "1",
          MAX_ROUNDS: "3",
          OLD_HEAD_SHA: oldSha,
          COMMENT_PAYLOAD: commentPayload,
          COMMENT_OUT: path.join(tmpDir, "comment.md"),
          SUMMARY_PAYLOAD: summaryPayload,
          ...envOverrides,
        },
      });
      return {
        outputs,
        comment: JSON.parse(fs.readFileSync(commentPayload, "utf8")),
        summary: JSON.parse(fs.readFileSync(summaryPayload, "utf8")),
      };
    };

    const synced = await stageFor({
      EVAL_STATUS: "unblocked",
      STALE_BASE_VERDICT: "exit-synced",
      STALE_BASE_COMMIT_SHA: mergedSha,
    });
    assert.equal(synced.outputs["unblock-status"], "unblocked");
    assert.equal(synced.outputs["should-post"], "false");
    assert.equal(synced.outputs["needs-human-label"], "false");
    assert.equal(synced.outputs["escalation-label"], "");
    assert.equal(synced.summary.metrics.pushed, true);
    assert.equal(synced.summary.metrics.headSha, mergedSha.slice(0, 12));

    const noWork = await stageFor({
      STALE_BASE_VERDICT: "exit-no-work",
    });
    assert.equal(noWork.outputs["unblock-status"], "skipped");
    assert.equal(noWork.outputs["should-post"], "false");

    const escalated = await stageFor({
      EVAL_STATUS: "needs-session",
      SHOULD_ESCALATE: "true",
      STALE_BASE_VERDICT: "escalate-conflict",
      STALE_BASE_MESSAGE: "Merge conflict in README.md",
    });
    assert.equal(escalated.outputs["unblock-status"], "needs-session");
    assert.equal(escalated.outputs["should-post"], "true");
    assert.equal(escalated.outputs["needs-human-label"], "false");
    assert.equal(escalated.outputs["escalation-label"], "needs-session");
    assert.equal(
      escalated.comment.escalationReason,
      "Merge conflict in README.md",
    );

    const staleMergeFailed = await stageFor({
      ELIGIBLE: "false",
      EVAL_STATUS: "push-failed",
      REASON: "Failing check run detected on PR",
      MARKER:
        "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=abc attempt=1 -->",
    });
    assert.equal(staleMergeFailed.outputs["unblock-status"], "push-failed");
    assert.equal(staleMergeFailed.outputs["should-post"], "false");
    assert.equal(staleMergeFailed.outputs["round-marker"], "");
    assert.equal(staleMergeFailed.outputs["needs-human-label"], "false");
    assert.equal(staleMergeFailed.outputs["escalation-label"], "");
    assert.equal(staleMergeFailed.summary.status, "fail");
    assert.match(staleMergeFailed.summary.summary, /stale-base merge failed/iu);

    const conflictCtxDir = path.join(tmpDir, "conflict-ctx");
    const evalPayloadPath = path.join(tmpDir, "eval-conflict.json");
    fs.writeFileSync(evalPayloadPath, JSON.stringify({ prNumber: 88 }), "utf8");
    const { stageWorkflowPayload } = await loadEsm(
      "stage-workflow-payload.mjs",
    );
    stageWorkflowPayload("unblock-stage-context", {
      EVAL_PAYLOAD_FILE: evalPayloadPath,
      UNBLOCK_PROMPT: "Unblock PR #88",
      STALE_BASE_OUTCOME: "conflict",
      STALE_BASE_MESSAGE: "Merge conflict in src/app.ts",
      CONTEXT_DIR: conflictCtxDir,
      PR_NUMBER: "88",
      RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: path.join(tmpDir, "stage-out"),
    });
    const stagedPrompt = fs.readFileSync(
      path.join(conflictCtxDir, "unblock-context.md"),
      "utf8",
    );
    assert.match(stagedPrompt, /## Stale-base merge conflict/u);
    assert.match(stagedPrompt, /Merge conflict in src\/app\.ts/u);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("computeUnblockResolution and unblock:finalize-resolution resolve eligible, eval-status, and should-escalate across all outcomes", async () => {
  const { computeUnblockResolution, finalizeUnblockResolution } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const { dispatchAutomationScript } = await loadEsm(
    "../actions/run-automation-script/dispatch.mjs",
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "skipped",
      staleBaseVerdict: "",
    }),
    { eligible: true, evalStatus: "pending", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "true",
      mintSkipStatus: "skipped-kill-switch",
      staleBaseOutcome: "failure",
      staleBaseVerdict: "escalate-conflict",
    }),
    { eligible: false, evalStatus: "skipped", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "failure",
      staleBaseVerdict: "",
    }),
    { eligible: false, evalStatus: "push-failed", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "success",
      staleBaseVerdict: "exit-synced",
    }),
    { eligible: false, evalStatus: "unblocked", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "success",
      staleBaseVerdict: "exit-no-work",
    }),
    { eligible: false, evalStatus: "skipped", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "success",
      staleBaseVerdict: "escalate-conflict",
    }),
    { eligible: false, evalStatus: "needs-session", shouldEscalate: true },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "success",
      staleBaseVerdict: "proceed-to-agent",
    }),
    { eligible: true, evalStatus: "pending", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "false",
      unblockStatus: "escalate-max-rounds",
      unblockShouldEscalate: "true",
      mintSkipStatus: "",
      staleBaseOutcome: "skipped",
      staleBaseVerdict: "",
    }),
    {
      eligible: false,
      evalStatus: "escalate-max-rounds",
      shouldEscalate: true,
    },
  );

  const jsonOutputs = {};
  await dispatchAutomationScript("unblock:finalize-resolution", {
    core: {
      setOutput(k, v) {
        jsonOutputs[k] = String(v);
      },
    },
    env: {
      RESOLUTION_JSON: JSON.stringify({
        unblockEligible: "true",
        unblockStatus: "pending",
        unblockShouldEscalate: null,
        mintSkipStatus: null,
        staleBaseOutcome: "success",
        staleBaseVerdict: "escalate-conflict",
      }),
    },
  });
  assert.deepEqual(jsonOutputs, {
    eligible: "false",
    "eval-status": "needs-session",
    "should-escalate": "true",
  });

  const envOutputs = {};
  await finalizeUnblockResolution({
    core: {
      setOutput(k, v) {
        envOutputs[k] = String(v);
      },
    },
    env: {
      UNBLOCK_ELIGIBLE: "true",
      UNBLOCK_STATUS: "pending",
      STALE_BASE_OUTCOME: "failure",
    },
  });
  assert.deepEqual(envOutputs, {
    eligible: "false",
    "eval-status": "push-failed",
    "should-escalate": "false",
  });

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: " false ",
      unblockStatus: " skipped ",
      unblockShouldEscalate: " false ",
      mintSkipStatus: "",
      staleBaseOutcome: "skipped",
      staleBaseVerdict: "",
    }),
    { eligible: false, evalStatus: "skipped", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: " true ",
      unblockStatus: "pending",
      unblockShouldEscalate: " true ",
      mintSkipStatus: " skipped-kill-switch ",
      staleBaseOutcome: " failure ",
      staleBaseVerdict: "",
    }),
    { eligible: false, evalStatus: "skipped", shouldEscalate: false },
  );

  assert.deepEqual(
    computeUnblockResolution({
      unblockEligible: "true",
      unblockStatus: "pending",
      unblockShouldEscalate: "false",
      mintSkipStatus: "",
      staleBaseOutcome: "success",
      staleBaseVerdict: "constructor",
    }),
    { eligible: true, evalStatus: "pending", shouldEscalate: false },
  );

  for (const badJson of ["null", "[]", '"string"', "42"]) {
    await assert.rejects(
      finalizeUnblockResolution({
        core: { setOutput() {} },
        env: { RESOLUTION_JSON: badJson },
      }),
      { name: "TypeError", message: /RESOLUTION_JSON must be a JSON object/u },
    );
  }
});

test("unblock-pull-request.yml wires stale-base sync and finalize-resolution cleanly", () => {
  const wfDoc = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  );
  const actionDoc = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/run-automation-script/action.yml"),
      "utf8",
    ),
  );
  const resolveJob = wfDoc.jobs["resolve-unblock"];
  const resolveSteps = resolveJob.steps;
  const collectOpts = resolveSteps.find(({ id }) => id === "collect").with[
    "options-json"
  ];
  for (const key of [
    "failed-run-id",
    "failed-head-sha",
    "trigger-event",
    "merge-group-base-sha",
    "stale-base-sync",
    "conflict-action",
  ]) {
    assert.ok(collectOpts.includes(`"${key}":`), `collect forwards ${key}`);
  }
  const syncStep = resolveSteps.find(({ id }) => id === "stale-base-sync");
  assert.equal(syncStep.with.script, "unblock:sync-stale-base");
  assert.equal(
    syncStep.with["github-token"],
    `${"$"}{{ steps.mint.outputs.token || github.token }}`,
  );
  assert.equal(
    resolveSteps.find(({ id }) => id === "mint").with.activity,
    "unblock",
  );

  const finalizeStep = resolveSteps.find(({ id }) => id === "finalize");
  assert.equal(finalizeStep.with.script, "unblock:finalize-resolution");
  assert.match(
    finalizeStep.if,
    /!cancelled\(\) && \(success\(\) \|\| steps\.stale-base-sync\.outcome == 'failure'\)/u,
  );
  assert.match(
    finalizeStep.env.RESOLUTION_JSON,
    /steps\.stale-base-sync\.outcome/u,
  );
  assert.match(
    finalizeStep.env.RESOLUTION_JSON,
    /steps\.mint\.outputs\.skip-status/u,
  );
  assert.equal(
    resolveJob.outputs.eligible,
    `${"$"}{{ steps.finalize.outputs.eligible }}`,
  );
  assert.equal(
    resolveJob.outputs["eval-status"],
    `${"$"}{{ steps.finalize.outputs.eval-status }}`,
  );
  assert.equal(
    resolveJob.outputs["should-escalate"],
    `${"$"}{{ steps.finalize.outputs.should-escalate }}`,
  );
  for (const outName of [
    "eligible",
    "eval-status",
    "should-escalate",
    "escalation-label",
  ]) {
    assert.equal(
      actionDoc.outputs[outName].value,
      `${"$"}{{ steps.js.outputs.${outName} }}`,
    );
  }
  const publishActionDoc = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/publish-unblock-result/action.yml"),
      "utf8",
    ),
  );
  const publishStep = publishActionDoc.runs.steps.find(
    ({ id }) => id === "publish",
  );
  assert.equal(
    publishStep.env.ESCALATION_LABEL,
    `${"$"}{{ steps.stage-publish.outputs.escalation-label }}`,
  );

  const stageStep = resolveSteps.find(({ id }) => id === "stage-context");
  assert.equal(
    stageStep.if,
    `${"$"}{{ steps.evaluate.outputs.unblock-eligible == 'true' && steps.finalize.outputs.eligible == 'true' }}`,
  );
  assert.equal(
    stageStep.env.STALE_BASE_OUTCOME,
    `${"$"}{{ steps.stale-base-sync.outputs.stale-base-outcome }}`,
  );
  assert.equal(
    stageStep.env.STALE_BASE_MESSAGE,
    `${"$"}{{ steps.stale-base-sync.outputs.stale-base-message }}`,
  );
  const publishMint = wfDoc.jobs["publish-unblock"].steps.find(
    ({ id }) => id === "mint",
  );
  assert.match(
    publishMint.if,
    /needs\.resolve-unblock\.outputs\.should-escalate == 'true'/u,
  );
});
