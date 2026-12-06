"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function readOutcomeScript() {
  const actionPath = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "report-lane-outcome",
    "action.yml",
  );
  const source = fs.readFileSync(actionPath, "utf8");
  const marker = "        script: |\n";
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "report-lane-outcome must carry a literal script");
  return source
    .slice(start + marker.length)
    .split("\n")
    .map((line) => (line.trim() === "" ? "" : line.slice(10)))
    .join("\n");
}

async function runReportOutcome({
  outcome,
  executionFile,
  credential = "",
  fallbackReason = "",
  laneId = "",
}) {
  const actionDir = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "report-lane-outcome",
  );
  const envPatch = {
    ACTION_PATH: actionDir,
    LANE_OUTCOME: outcome,
    EXECUTION_FILE: executionFile,
    LANE_NAME: "Claude review",
    CREDENTIAL: credential,
    FALLBACK_REASON: fallbackReason,
    LANE_ID: laneId,
  };
  const prev = {};
  for (const [key, value] of Object.entries(envPatch)) {
    prev[key] = process.env[key];
    process.env[key] = value;
  }
  const outputs = {};
  const notices = [];
  const warnings = [];
  const errors = [];
  const failed = [];
  const core = {
    setOutput: (k, v) => {
      outputs[k] = String(v);
    },
    notice: (msg) => notices.push(msg),
    warning: (msg) => warnings.push(msg),
    error: (msg) => errors.push(msg),
    setFailed: (msg) => failed.push(msg),
  };
  try {
    await new AsyncFunction("require", "core", readOutcomeScript())(
      require,
      core,
    );
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return { outputs, notices, warnings, errors, failed };
}

test("_agent-leg.yml passes hide-trace-ids: 'true' to upload-lane-transcript", () => {
  const { doc } = readWorkflow("_agent-leg.yml");
  const job = doc.jobs["run-agent-leg"];
  const transcriptStep = job.steps.find(
    (step) => step.uses === "$/.github/actions/upload-lane-transcript",
  );
  assert.ok(
    transcriptStep,
    "_agent-leg.yml must invoke upload-lane-transcript",
  );
  assert.equal(
    String(transcriptStep.with?.["hide-trace-ids"]),
    "true",
    "_agent-leg.yml must pass hide-trace-ids: 'true' so OTel trace IDs do not false-positive as R2 key pairs",
  );
});

test("factory-dossier.yml guards Write dossier step summary on steps.emit.outcome == 'success'", () => {
  const { doc } = readWorkflow("factory-dossier.yml");
  const summaryStep = doc.jobs["publish-dossier"].steps.find(
    (step) =>
      step.uses === "$/.github/actions/run-factory-core" &&
      step.with?.command === "render-summary",
  );
  assert.ok(summaryStep, "factory-dossier.yml must define render-summary step");
  assert.match(
    String(summaryStep.if ?? ""),
    /steps\.emit\.outcome\s*==\s*'success'/u,
    "Write dossier step summary must guard on steps.emit.outcome == 'success' to avoid ENOENT after upstream failures",
  );
});

test("report-lane-outcome accepts api-keys-disabled fallback-reason and lists it in validation errors", async () => {
  const tmpDir = makeTemporaryDirectory("fallback-reason-");
  const executionFile = path.join(tmpDir, "execution.json");
  fs.writeFileSync(
    executionFile,
    JSON.stringify([
      { type: "result", subtype: "success", is_error: false, num_turns: 3 },
    ]),
  );

  const ok = await runReportOutcome({
    outcome: "success",
    executionFile,
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "api-keys-disabled",
    laneId: "factory-work",
  });
  assert.deepEqual(ok.failed, []);
  assert.equal(ok.outputs.review_failed, "false");
  assert.equal(ok.outputs.review_ran, "true");
  assert.equal(ok.notices.length, 1);
  const record = JSON.parse(ok.outputs.record);
  assert.equal(record.credential.secret, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.deepEqual(record.fallback, { reason: "api-keys-disabled" });
  assert.equal(record.turns, 3);

  const invalid = await runReportOutcome({
    outcome: "success",
    executionFile,
    fallbackReason: "bogus-reason",
  });
  assert.equal(invalid.failed.length, 1);
  assert.match(invalid.failed[0], /api-keys-disabled/u);
});

test("every permission-mode: dontAsk leg across factory workflows defines allowed-tools including Read, Grep, Glob", () => {
  const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
  const factoryFiles = fs
    .readdirSync(workflowsDir)
    .filter((f) => f.startsWith("factory-") && f.endsWith(".yml"))
    .sort();
  assert.ok(factoryFiles.includes("factory-intake.yml"));
  assert.ok(factoryFiles.includes("factory-dossier.yml"));
  assert.ok(factoryFiles.includes("factory-pr-pipeline.yml"));

  const LEG_WORKFLOWS = new Set([
    "$/" + ".github/workflows/_agent-leg.yml",
    "$/" + ".github/workflows/_three-leg-stage.yml",
    "$/" + ".github/workflows/_sharded-three-leg-stage.yml",
  ]);
  let checkedLegs = 0;
  for (const wfFile of factoryFiles) {
    const { doc } = readWorkflow(wfFile);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (!LEG_WORKFLOWS.has(job?.uses)) continue;
      if (job.with?.["permission-mode"] !== "dontAsk") continue;
      checkedLegs += 1;
      const rawAllowed = String(job.with?.["allowed-tools"] ?? "");
      const allowedList = rawAllowed
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const requiredTool of ["Read", "Grep", "Glob"]) {
        assert.ok(
          allowedList.includes(requiredTool),
          `${wfFile}:${jobId} (permission-mode: dontAsk) must list ${requiredTool} in allowed-tools`,
        );
      }
    }
  }
  assert.ok(
    checkedLegs >= 10,
    `expected at least 10 dontAsk stage/leg calls across factory workflows, checked ${checkedLegs}`,
  );
});

test("intake-triage, dossier-explore, and dossier-research prompts instruct reading .factory-context/context.json with Read and contain zero em-dashes", () => {
  const promptFiles = [
    "packages/factory-core/src/slices/intake/intake-triage.md",
    "packages/factory-core/src/slices/dossier/dossier-explore.md",
    "packages/factory-core/src/slices/dossier/dossier-research.md",
  ];
  for (const relPath of promptFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(
      content,
      /\.factory-context\/context\.json/u,
      `${relPath} must explicitly name .factory-context/context.json`,
    );
    assert.match(
      content,
      /Read/u,
      `${relPath} must instruct reading context with Read`,
    );
    assert.doesNotMatch(
      content,
      /\u2014/u,
      `${relPath} must not contain em-dashes`,
    );
  }
});

async function runWorkflowGithubScript(
  script,
  {
    env = {},
    github = {},
    context = { repo: { owner: "acme", repo: "demo" } },
  } = {},
) {
  const prev = {};
  for (const [key, value] of Object.entries(env)) {
    prev[key] = process.env[key];
    process.env[key] = String(value);
  }
  const outputs = {};
  const core = {
    setOutput: (k, v) => {
      outputs[k] = String(v);
    },
    info: () => {},
  };
  try {
    await new AsyncFunction("require", "core", "github", "context", script)(
      require,
      core,
      github,
      context,
    );
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return { outputs };
}

test("factory-pr-pipeline-unblock.yml omits round marker on mint/push failure so head SHA can be retried cleanly", async () => {
  const { text, doc } = readWorkflow("factory-pr-pipeline-unblock.yml");
  assert.doesNotMatch(
    text,
    /\u2014/u,
    "factory-pr-pipeline-unblock.yml must not contain em-dashes",
  );

  const steps = doc.jobs["publish-unblock"].steps;
  const validateStep = steps.find((s) => s.id === "validate-threads");
  const stageStep = steps.find((s) => s.id === "stage-publish");
  const publishStep = steps.find((s) => s.id === "publish");
  assert.ok(validateStep && stageStep && publishStep);
  assert.match(
    String(validateStep.if ?? ""),
    /steps\.mint\.outcome\s*!=\s*'failure'/u,
  );
  assert.equal(
    stageStep.env?.PATCH_NAME,
    `\${{ needs.unblock-pr.outputs.patch-artifact }}`,
  );
  assert.equal(stageStep.env?.MINT_OUTCOME, `\${{ steps.mint.outcome }}`);
  assert.equal(
    publishStep.env?.MARKER,
    `\${{ steps.stage-publish.outputs.round-marker }}`,
  );

  const {
    evaluateUnblockEligibility,
    formatUnblockRoundMarker,
    renderUnblockStickyComment,
  } = await import(
    path.join(REPO_ROOT, "packages", "factory-core", "src", "index.mjs")
  );

  const headA = "a".repeat(40);
  const headB = "b".repeat(40);
  const marker1A = formatUnblockRoundMarker({ round: 1, headSha: headA });
  const marker2B = formatUnblockRoundMarker({ round: 2, headSha: headB });

  const runPublishFlow = async ({
    headSha,
    round = 1,
    marker,
    patchName = "",
    mintOutcome = "skipped",
    pushOutcome = "skipped",
    pushed = "",
    pushRejectedReason = "",
    artifactData = {
      status: "fixed",
      summary: "Applied targeted fix",
      verification_command: "npm test",
      escalation_reason: "",
    },
    existingComments = [],
    renderComment = true,
  }) => {
    const tmpDir = makeTemporaryDirectory("unblock-wedge-");
    const outputDir = path.join(tmpDir, "out");
    fs.mkdirSync(outputDir, { recursive: true });
    const artifactName = "unblock-output.json";
    fs.writeFileSync(
      path.join(outputDir, artifactName),
      JSON.stringify(artifactData),
      "utf8",
    );
    const commentPayloadPath = path.join(tmpDir, "comment-payload.json");
    const commentOutPath = path.join(tmpDir, "comment.md");
    const summaryPayloadPath = path.join(tmpDir, "summary-payload.json");

    const postedComments = [];
    const updatedComments = [];
    const addedLabels = [];
    const github = {
      paginate: async () => existingComments,
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (req) => {
            postedComments.push(req);
          },
          updateComment: async (req) => {
            updatedComments.push(req);
          },
          addLabels: async (req) => {
            addedLabels.push(req);
          },
        },
      },
    };

    const stageRes = await runWorkflowGithubScript(stageStep.with.script, {
      github,
      env: {
        PR_NUMBER: "21239",
        ELIGIBLE: "true",
        EVAL_STATUS: "eligible",
        SHOULD_ESCALATE: "false",
        ROUND: String(round),
        MAX_ROUNDS: "3",
        REASON: "admitted",
        MARKER: marker,
        ARTIFACT_NAME: artifactName,
        PATCH_NAME: patchName,
        OUTPUT_DIR: outputDir,
        MINT_OUTCOME: mintOutcome,
        PUSHED: pushed,
        PUSH_REJECTED_REASON: pushRejectedReason,
        PUSH_OUTCOME: pushOutcome,
        NEW_HEAD_SHA: pushed === "true" ? headB : "",
        OLD_HEAD_SHA: headSha,
        RESOLVED_THREAD_COUNT: "0",
        COMMENT_PAYLOAD: commentPayloadPath,
        COMMENT_OUT: commentOutPath,
        SUMMARY_PAYLOAD: summaryPayloadPath,
      },
    });

    const commentPayload = fs.existsSync(commentPayloadPath)
      ? JSON.parse(fs.readFileSync(commentPayloadPath, "utf8"))
      : null;
    const summaryPayload = JSON.parse(
      fs.readFileSync(summaryPayloadPath, "utf8"),
    );

    if (renderComment && commentPayload) {
      fs.writeFileSync(
        commentOutPath,
        renderUnblockStickyComment(commentPayload),
        "utf8",
      );
    }

    const publishRes = await runWorkflowGithubScript(publishStep.with.script, {
      github,
      env: {
        PR_NUMBER: "21239",
        UNBLOCK_STATUS: stageRes.outputs["unblock-status"],
        UNBLOCK_SUMMARY: stageRes.outputs["unblock-summary"],
        ROUND: String(round),
        MAX_ROUNDS: "3",
        MARKER: stageRes.outputs["round-marker"],
        SHOULD_POST: stageRes.outputs["should-post"],
        EXISTING_COMMENT_ID: stageRes.outputs["existing-comment-id"],
        NEEDS_HUMAN_LABEL: stageRes.outputs["needs-human-label"],
        COMMENT_OUT: commentOutPath,
      },
    });

    const body = updatedComments[0]?.body ?? postedComments[0]?.body ?? "";
    return {
      stageOutputs: stageRes.outputs,
      publishOutputs: publishRes.outputs,
      commentPayload,
      summaryPayload,
      body,
      addedLabels,
    };
  };

  for (const renderComment of [true, false]) {
    const res = await runPublishFlow({
      headSha: headA,
      round: 1,
      marker: marker1A,
      patchName: "unblock-patch.diff",
      mintOutcome: "failure",
      pushOutcome: "skipped",
      pushed: "",
      renderComment,
    });
    assert.equal(res.stageOutputs["unblock-status"], "push-failed");
    assert.equal(res.publishOutputs["unblock-status"], "push-failed");
    assert.equal(res.stageOutputs["round-marker"], "");
    assert.equal(res.commentPayload.marker, "");
    assert.equal(res.summaryPayload.status, "fail");
    assert.equal(res.addedLabels.length, 0);
    assert.doesNotMatch(res.body, /<!--\s*factory-unblock-round:/u);
    const retryEval = evaluateUnblockEligibility({
      unblockEnabled: true,
      headSha: headA,
      prState: "OPEN",
      ciStatusFailed: true,
      comments: [
        {
          user: { login: "github-actions[bot]", type: "Bot" },
          body: res.body,
        },
      ],
    });
    assert.equal(retryEval.status, "eligible");
    assert.equal(retryEval.eligible, true);
    assert.equal(retryEval.nextRound, 1);
  }

  const priorBody = renderUnblockStickyComment({
    status: "unblocked",
    round: 1,
    maxRounds: 3,
    summary: "Round 1 fixed lint",
    pushed: true,
    newHeadSha: headB,
    marker: marker1A,
  });
  for (const pushOutcome of ["failure", "success"]) {
    const res = await runPublishFlow({
      headSha: headB,
      round: 2,
      marker: marker2B,
      patchName: "unblock-patch.diff",
      mintOutcome: "success",
      pushOutcome,
      pushed: pushOutcome === "success" ? "false" : "",
      existingComments: [
        {
          id: 99,
          user: { login: "github-actions[bot]", type: "Bot" },
          body: priorBody,
        },
      ],
    });
    assert.equal(res.stageOutputs["unblock-status"], "push-failed");
    assert.equal(res.stageOutputs["round-marker"], "");
    assert.ok(res.body.includes(marker1A), "must preserve prior round marker");
    assert.ok(
      !res.body.includes(marker2B),
      "must not emit round marker for failed push head",
    );
    const retryEval = evaluateUnblockEligibility({
      unblockEnabled: true,
      headSha: headB,
      prState: "OPEN",
      ciStatusFailed: true,
      comments: [
        {
          user: { login: "github-actions[bot]", type: "Bot" },
          body: res.body,
        },
      ],
    });
    assert.equal(retryEval.status, "eligible");
    assert.equal(retryEval.nextRound, 2);
  }

  const pushedRes = await runPublishFlow({
    headSha: headA,
    round: 1,
    marker: marker1A,
    patchName: "unblock-patch.diff",
    mintOutcome: "success",
    pushOutcome: "success",
    pushed: "true",
  });
  assert.equal(pushedRes.stageOutputs["unblock-status"], "unblocked");
  assert.equal(pushedRes.stageOutputs["round-marker"], marker1A);
  assert.ok(pushedRes.body.includes(marker1A));
  const dupEval = evaluateUnblockEligibility({
    unblockEnabled: true,
    headSha: headA,
    prState: "OPEN",
    ciStatusFailed: true,
    comments: [
      {
        user: { login: "github-actions[bot]", type: "Bot" },
        body: pushedRes.body,
      },
    ],
  });
  assert.equal(dupEval.status, "already-attempted-head");

  const noChangesRes = await runPublishFlow({
    headSha: headA,
    round: 1,
    marker: marker1A,
    patchName: "",
    mintOutcome: "skipped",
    pushOutcome: "skipped",
    pushed: "",
    artifactData: {
      status: "no-changes",
      summary: "No code changes required",
      verification_command: "npm test",
      escalation_reason: "",
    },
  });
  assert.equal(noChangesRes.stageOutputs["unblock-status"], "no-changes");
  assert.equal(noChangesRes.stageOutputs["round-marker"], marker1A);
  assert.ok(noChangesRes.body.includes(marker1A));

  const rejectedRes = await runPublishFlow({
    headSha: headA,
    round: 1,
    marker: marker1A,
    patchName: "unblock-patch.diff",
    mintOutcome: "success",
    pushOutcome: "success",
    pushed: "false",
    pushRejectedReason:
      "patch touches restricted CI/config path(s): .github/ci.yml",
  });
  assert.equal(rejectedRes.stageOutputs["unblock-status"], "needs-human");
  assert.equal(rejectedRes.stageOutputs["round-marker"], "");
  assert.equal(rejectedRes.addedLabels.length, 1);
  assert.deepEqual(rejectedRes.addedLabels[0].labels, ["needs-human"]);
  assert.doesNotMatch(rejectedRes.body, /<!--\s*factory-unblock-round:/u);
});
