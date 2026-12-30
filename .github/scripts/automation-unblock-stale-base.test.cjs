"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("unblock:sync-stale-base and stageUnblockPublish handle merged, already-current, and conflict outcomes cleanly", async () => {
  const { stageUnblockPublish, syncStaleBaseBranch } = await loadEsm("automation-unblock-ops.mjs");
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

  const runSync = async (mergeFn, rawPlan = JSON.stringify(plan)) => {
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
      env: { STALE_BASE_PLAN_JSON: rawPlan },
    });
    return outputs;
  };

  assert.deepEqual(await runSync(async () => ({}), ""), {
    "stale-base-outcome": "skipped",
    "stale-base-verdict": "proceed-to-agent",
    "stale-base-commit-sha": "",
    "stale-base-message": "",
  });

  assert.deepEqual(
    await runSync(async () => ({}), JSON.stringify({ shouldMerge: false, reason: "disabled" })),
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
    const out = await runSync(async () => {
      mergeCalled = true;
      return { status: 201, data: { sha: mergedSha } };
    }, rawInvalidPlan);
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
    assert.equal(escalated.comment.escalationReason, "Merge conflict in README.md");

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
    const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
    stageWorkflowPayload("unblock-stage-context", {
      STANDARDS_DIR,
      EVAL_PAYLOAD_FILE: evalPayloadPath,
      UNBLOCK_PROMPT: "Unblock PR #88",
      STALE_BASE_OUTCOME: "conflict",
      STALE_BASE_MESSAGE: "Merge conflict in src/app.ts",
      CONTEXT_DIR: conflictCtxDir,
      PR_NUMBER: "88",
      RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: path.join(tmpDir, "stage-out"),
    });
    const stagedPrompt = fs.readFileSync(path.join(conflictCtxDir, "unblock-context.md"), "utf8");
    assert.match(stagedPrompt, /## Stale-base merge conflict/u);
    assert.match(stagedPrompt, /Merge conflict in src\/app\.ts/u);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("finalize receives each resolution input even when stale-base sync fails", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/unblock-pull-request.yml"), "utf8"),
  );
  const finalize = jobs["resolve-unblock"].steps.find(({ id }) => id === "finalize");
  const steps = {
    gate: { outputs: { enabled: "true" } },
    evaluate: {
      outputs: {
        "unblock-eligible": "eligible",
        "unblock-status": "pending",
        "unblock-should-escalate": "escalate",
        "unblock-deterministic-only": "deterministic",
      },
    },
    mint: { outputs: { "skip-status": "skip" } },
    "stale-base-sync": { outcome: "failure", outputs: { "stale-base-verdict": "conflict" } },
    "deterministic-fix": { outputs: { "deterministic-fix-verdict": "fixed" } },
  };
  assert.deepEqual(JSON.parse(evaluate(finalize.env.RESOLUTION_JSON, { steps })), {
    unblockEligible: "eligible",
    unblockStatus: "pending",
    unblockShouldEscalate: "escalate",
    unblockDeterministicOnly: "deterministic",
    mintSkipStatus: "skip",
    staleBaseOutcome: "failure",
    staleBaseVerdict: "conflict",
    deterministicFixVerdict: "fixed",
  });

  const afterFailure = finalize.if.replaceAll("success()", "false");
  assert.equal(evaluate(afterFailure, { steps }), true);
  steps["stale-base-sync"].outcome = "skipped";
  assert.equal(evaluate(afterFailure, { steps }), false);
});

test("a pull request that closed or targets another branch stops the run without a failure", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/unblock-pull-request.yml"), "utf8"),
  );
  const { steps } = jobs["resolve-unblock"];
  const mint = steps.find(({ id }) => id === "mint");
  assert.deepEqual(JSON.parse(mint.with["options-json"]), {
    "closed-pr-ok": true,
    "other-base-ok": true,
  });
  const eligible = {
    outputs: { "unblock-eligible": "true", "stale-base-should-merge": "true" },
  };
  for (const id of ["stale-base-sync", "deterministic-fix"]) {
    const condition = steps.find((step) => step.id === id).if;
    const runsAfter = (skipStatus) =>
      evaluate(condition, {
        steps: {
          evaluate: eligible,
          "stale-base-sync": { outputs: { "stale-base-verdict": "" } },
          mint: { outputs: { "skip-status": skipStatus } },
        },
      });
    const skips = ["skipped-kill-switch", "skipped-pr-closed", "skipped-pr-other-base"];
    assert.deepEqual(["", ...skips].map(runsAfter), [true, false, false, false]);
  }
});

test("computeUnblockResolution and unblock:finalize-resolution resolve eligible, eval-status, and should-escalate across all outcomes", async () => {
  const { computeUnblockResolution, finalizeUnblockResolution } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const { dispatchAutomationScript } = await loadEsm(
    "../actions/run-automation-script/dispatch.mjs",
  );

  for (const [label, overrides, [eligible, evalStatus, shouldEscalate, shouldPublish]] of [
    ["stale-base step skipped", { staleBaseOutcome: "skipped" }, [true, "pending", false, true]],
    [
      "kill switch wins over a failed merge",
      {
        unblockShouldEscalate: "true",
        mintSkipStatus: "skipped-kill-switch",
        staleBaseOutcome: "failure",
        staleBaseVerdict: "escalate-conflict",
      },
      [false, "skipped", false, false],
    ],
    [
      "stale-base step failed",
      { staleBaseOutcome: "failure" },
      [false, "push-failed", false, true],
    ],
    ["branch synced", { staleBaseVerdict: "exit-synced" }, [false, "unblocked", false, true]],
    [
      "synced with no work left",
      { staleBaseVerdict: "exit-no-work" },
      [false, "skipped", false, false],
    ],
    [
      "merge conflict",
      { staleBaseVerdict: "escalate-conflict" },
      [false, "needs-session", true, true],
    ],
    [
      "base already current",
      { staleBaseVerdict: "proceed-to-agent" },
      [true, "pending", false, true],
    ],
    [
      "round cap reached",
      {
        unblockEligible: "false",
        unblockStatus: "escalate-max-rounds",
        unblockShouldEscalate: "true",
        staleBaseOutcome: "skipped",
      },
      [false, "escalate-max-rounds", true, true],
    ],
    [
      "padded ineligible input",
      {
        unblockEligible: " false ",
        unblockStatus: " skipped ",
        unblockShouldEscalate: " false ",
        staleBaseOutcome: "skipped",
      },
      [false, "skipped", false, false],
    ],
    [
      "padded kill switch",
      {
        unblockEligible: " true ",
        unblockShouldEscalate: " true ",
        mintSkipStatus: " skipped-kill-switch ",
        staleBaseOutcome: " failure ",
      },
      [false, "skipped", false, false],
    ],
    [
      "pull request closed in the meantime",
      { mintSkipStatus: "skipped-pr-closed", staleBaseOutcome: "skipped" },
      [false, "skipped", false, false],
    ],
    ["unknown verdict", { staleBaseVerdict: "constructor" }, [true, "pending", false, true]],
  ]) {
    assert.deepEqual(
      computeUnblockResolution({
        unblockEligible: "true",
        unblockStatus: "pending",
        unblockShouldEscalate: "false",
        mintSkipStatus: "",
        staleBaseOutcome: "success",
        staleBaseVerdict: "",
        ...overrides,
      }),
      { eligible, evalStatus, shouldEscalate, shouldPublish },
      label,
    );
  }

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
    "should-publish": "true",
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
    "should-publish": "true",
  });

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
