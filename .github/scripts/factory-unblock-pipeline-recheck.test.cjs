"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { sanitizeFallback } = require("./factory-unblock-ops.cjs");
const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HEAD = "b".repeat(40);
const OTHER_HEAD = "c".repeat(40);
const REPO = "acme/demo";
const PR = 22165;
const TRIGGER_COMPLETED_AT = "2026-12-14T23:39:40Z";
const WF = ".github/workflows/factory-pr-pipeline.yml";
const EXIT_LINE = "Process completed with exit code 1.";
const SKIPPED_LINE = `${HEAD}: ${WF} completed with conclusion 'skipped' (https://github.com/${REPO}/actions/runs/1); refusing merge.`;
const LANES_PENDING_LINE = `no successful ci-lanes status on ${HEAD}; if a full run on this SHA is in flight, its ci-status check supersedes this one; otherwise re-run the full workflow. A full run that records ci-lanes=success on ${HEAD} re-runs this run; re-run it yourself only if it stays red after that.`;
const MISSING_VERDICT_MESSAGES = [
  EXIT_LINE,
  SKIPPED_LINE,
  EXIT_LINE,
  LANES_PENDING_LINE,
];

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  return parseWorkflow(fs.readFileSync(file, "utf8"));
}

function pipelineRun(id, event, status, conclusion, extra = {}) {
  return {
    id,
    event,
    status,
    conclusion,
    head_sha: HEAD,
    path: WF,
    referenced_workflows: [
      {
        path: "melodic-software/ci-workflows/.github/workflows/factory-pr-pipeline.yml@main",
        ref: "refs/heads/main",
      },
    ],
    head_repository: { full_name: REPO },
    pull_requests: [{ number: PR }],
    updated_at: "2026-12-14T23:43:44Z",
    ...extra,
  };
}

function gateCheck(messages, name = "CI Status") {
  return {
    name,
    conclusion: "failure",
    excerpt: "",
    annotations: messages.map((message, index) => ({
      path: ".github",
      start_line: 587 + index,
      annotation_level: "failure",
      title: "",
      message,
    })),
  };
}

async function loadFactoryCore() {
  return import(
    pathToFileURL(path.join(REPO_ROOT, "packages/factory-core/src/index.mjs"))
      .href
  );
}

async function runEscalation({
  runs = [],
  listRuns,
  checks = [gateCheck(MISSING_VERDICT_MESSAGES)],
  contextExtra = {},
  patchName = "",
  envExtra = {},
  existingComments = [],
  render = true,
  agentSummary = "CI never ran on this commit.",
}) {
  const doc = readWorkflow("factory-pr-pipeline-unblock.yml");
  const job = doc.jobs["publish-unblock"];
  const stageStep = job.steps.find((s) => s.id === "stage-publish");
  const publishStep = job.steps.find((s) => s.id === "publish");
  const {
    formatUnblockRoundMarker,
    normalizeFailingChecks,
    renderUnblockStickyComment,
  } = await loadFactoryCore();
  const marker = formatUnblockRoundMarker({ round: 1, headSha: HEAD });
  const dir = makeTemporaryDirectory("unblock-pipeline-recheck-");
  const contextFile = path.join(dir, "context.json");
  const commentPayload = path.join(dir, "comment-payload.json");
  const commentOut = path.join(dir, "comment.md");
  fs.writeFileSync(
    contextFile,
    JSON.stringify({
      headSha: HEAD,
      failingChecks: normalizeFailingChecks(checks),
      reviewFindings: [],
      unresolvedThreads: [],
      ...contextExtra,
    }),
  );
  fs.writeFileSync(
    path.join(dir, "unblock-output.json"),
    JSON.stringify({
      status: "needs-human",
      summary: agentSummary,
      changed_files: [],
      verification_command: "",
      verification_passed: false,
      escalation_reason: "factory-pr-pipeline.yml was skipped on this head.",
    }),
  );

  const runQueries = [];
  const labels = [];
  const posted = [];
  const notices = [];
  const github = {
    paginate: async () => existingComments,
    rest: {
      actions: {
        listWorkflowRuns:
          listRuns ??
          (async (req) => {
            runQueries.push(req);
            return { data: { workflow_runs: runs } };
          }),
      },
      issues: {
        listComments: () => {},
        createComment: async (req) => posted.push(req),
        updateComment: async (req) => posted.push(req),
        addLabels: async (req) => labels.push(req),
      },
    },
  };
  const context = { repo: { owner: "acme", repo: "demo" } };
  const stage = {};
  await runFactoryScriptStep(stageStep, {
    github,
    context,
    core: {
      setOutput: (k, v) => {
        stage[k] = String(v);
      },
      info: () => {},
      notice: (message) => notices.push(message),
    },
    env: {
      PR_NUMBER: String(PR),
      ELIGIBLE: "true",
      EVAL_STATUS: "eligible",
      SHOULD_ESCALATE: "false",
      ROUND: "1",
      MAX_ROUNDS: "3",
      REASON: "admitted for unblock round 1 of 3",
      MARKER: marker,
      ARTIFACT_NAME: "unblock-output.json",
      PATCH_NAME: patchName,
      AGENT_OUTCOME: "success",
      OUTPUT_DIR: dir,
      MINT_OUTCOME: "skipped",
      PUSHED: patchName ? "true" : "",
      PUSH_OUTCOME: patchName ? "success" : "skipped",
      OLD_HEAD_SHA: HEAD,
      CONTEXT_FILE: contextFile,
      PIPELINE_WORKFLOW: "factory-pr-pipeline.yml",
      GATE_CHECK_NAME: "CI Status",
      TRIGGER_COMPLETED_AT,
      TRIGGER_RUN_ID: "49421466229",
      TRIGGER_WORKFLOW_PATH: ".github/workflows/pr-require-checks.yml",
      RESOLVED_THREAD_COUNT: "0",
      COMMENT_PAYLOAD: commentPayload,
      COMMENT_OUT: commentOut,
      SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      ...envExtra,
    },
  });
  if (render && fs.existsSync(commentPayload)) {
    fs.writeFileSync(
      commentOut,
      renderUnblockStickyComment(
        JSON.parse(fs.readFileSync(commentPayload, "utf8")),
      ),
    );
  }
  await runFactoryScriptStep(publishStep, {
    github,
    context,
    core: { setOutput: () => {} },
    env: {
      PR_NUMBER: String(PR),
      UNBLOCK_STATUS: stage["unblock-status"],
      UNBLOCK_SUMMARY: stage["unblock-summary"],
      ROUND: "1",
      MAX_ROUNDS: "3",
      MARKER: stage["round-marker"],
      PUSH_FAILURE_MARKER: stage["push-failure-marker"],
      DEFERRAL_MARKER: stage["deferral-marker"],
      SHOULD_POST: stage["should-post"],
      EXISTING_COMMENT_ID: stage["existing-comment-id"],
      NEEDS_HUMAN_LABEL: stage["needs-human-label"],
      COMMENT_OUT: commentOut,
    },
  });
  const summary = JSON.parse(
    fs.readFileSync(path.join(dir, "summary.json"), "utf8"),
  );
  return { stage, labels, posted, notices, runQueries, summary, marker };
}

function assertNoEscalation(result, runId = 2) {
  const deferral = `<!-- factory-unblock-deferred: run=${runId} head=${HEAD} -->`;
  assert.equal(result.stage["unblock-status"], "deferred");
  assert.equal(result.stage["needs-human-label"], "false");
  assert.equal(result.stage["round-marker"], "");
  assert.equal(result.stage["deferral-marker"], deferral);
  assert.deepEqual(result.labels, []);
  assert.equal(result.posted.length, 1);
  assert.ok(result.posted[0].body.includes(deferral));
  assert.ok(!result.posted[0].body.includes(result.marker));
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], /next required-checks run decides/u);
  assert.match(
    result.notices[0],
    /If that pipeline run is cancelled, re-run CI Status on this head\./u,
  );
  assert.match(result.posted[0].body, /^### Factory Unblock: Deferred \(/mu);
  assert.doesNotMatch(result.posted[0].body, /Round \d+\/\d+/u);
  assert.equal(result.summary.metrics.unblockStatus, "deferred");
}

function assertEscalatedAsBefore(result, label) {
  assert.equal(result.stage["unblock-status"], "needs-human", label);
  assert.equal(result.stage["needs-human-label"], "true", label);
  assert.equal(result.stage["round-marker"], result.marker, label);
  assert.deepEqual(result.labels[0]?.labels, ["needs-human"], label);
  assert.equal(result.posted.length, 1, label);
  assert.ok(result.posted[0].body.includes(result.marker), label);
  assert.deepEqual(result.notices, [], label);
}

test("publish-unblock can read the pipeline runs and the unblock context", () => {
  const job = readWorkflow("factory-pr-pipeline-unblock.yml").jobs[
    "publish-unblock"
  ];
  assert.equal(job.permissions.actions, "read");
  const env = job.steps.find((s) => s.id === "stage-publish").env;
  assert.equal(
    env.CONTEXT_FILE,
    `\${{ runner.temp }}/factory-unblock-context/context.json`,
  );
  assert.equal(env.PIPELINE_WORKFLOW, `\${{ inputs.pipeline-workflow }}`);
  assert.equal(env.GATE_CHECK_NAME, `\${{ inputs.gate-check-name }}`);
  assert.equal(
    env.TRIGGER_COMPLETED_AT,
    `\${{ github.event.workflow_run.updated_at }}`,
  );
  assert.equal(env.TRIGGER_RUN_ID, `\${{ github.event.workflow_run.id }}`);
  assert.equal(
    env.TRIGGER_WORKFLOW_PATH,
    `\${{ github.event.workflow_run.path }}`,
  );
});

test("a live pull_request pipeline run at the head withholds the escalation", async () => {
  for (const status of ["queued", "in_progress", "requested", "pending"]) {
    const result = await runEscalation({
      runs: [
        pipelineRun(2, "pull_request", status, null),
        pipelineRun(1, "pull_request_target", "completed", "skipped"),
      ],
    });
    assertNoEscalation(result);
    assert.deepEqual(result.runQueries, [
      {
        owner: "acme",
        repo: "demo",
        workflow_id: "factory-pr-pipeline.yml",
        head_sha: HEAD,
        per_page: 50,
      },
    ]);
  }
});

test("a pull_request pipeline success after the triggering gate run withholds the escalation", async () => {
  const result = await runEscalation({
    runs: [
      pipelineRun(1, "pull_request_target", "completed", "skipped"),
      pipelineRun(3, "pull_request", "completed", "success"),
    ],
  });
  assertNoEscalation(result, 3);
  assert.match(result.notices[0], /run 3 succeeded at bbbbbbbbbbbb/u);
});

test("a head whose pipeline runs give no pending or unseen verdict escalates as before", async () => {
  const cases = {
    "only a skipped run": [
      pipelineRun(1, "pull_request_target", "completed", "skipped"),
    ],
    "a newer failed run over an older success": [
      pipelineRun(3, "pull_request", "completed", "success"),
      pipelineRun(4, "pull_request", "completed", "failure"),
    ],
    "a success the gate already saw": [
      pipelineRun(3, "pull_request", "completed", "success", {
        updated_at: "2026-12-14T23:30:00Z",
      }),
    ],
    "a run waiting on an approval": [
      pipelineRun(2, "pull_request", "waiting", null),
    ],
    "a live run from another repository": [
      pipelineRun(2, "pull_request", "in_progress", null, {
        head_repository: { full_name: "fork/demo" },
      }),
    ],
    "a live run for another pull request": [
      pipelineRun(2, "pull_request", "in_progress", null, {
        pull_requests: [{ number: PR + 1 }],
      }),
    ],
    "a live run at another head": [
      pipelineRun(2, "pull_request", "in_progress", null, {
        head_sha: OTHER_HEAD,
      }),
    ],
    "a newest live pull_request_target run": [
      pipelineRun(2, "pull_request_target", "in_progress", null),
    ],
    "a live run of another workflow file": [
      pipelineRun(2, "pull_request", "in_progress", null, {
        path: ".github/workflows/other.yml",
      }),
    ],
    "a live run pinned to another pipeline workflow": [
      pipelineRun(2, "pull_request", "in_progress", null, {
        referenced_workflows: [
          {
            path: "someone/else/.github/workflows/factory-pr-pipeline.yml@main",
            ref: "refs/heads/main",
          },
        ],
      }),
    ],
    "a live run without the pinned pipeline workflow": [
      pipelineRun(2, "pull_request", "in_progress", null, {
        referenced_workflows: [],
      }),
    ],
    "no run": [],
  };
  for (const [label, runs] of Object.entries(cases)) {
    assertEscalatedAsBefore(await runEscalation({ runs }), label);
  }
});

test("a success does not withhold an escalation that the pipeline run itself triggered", async () => {
  const success = [pipelineRun(3, "pull_request", "completed", "success")];
  const cases = {
    "a pipeline-run trigger": { TRIGGER_WORKFLOW_PATH: WF },
    "the same run as the trigger": { TRIGGER_RUN_ID: "3" },
    "no trigger time": { TRIGGER_COMPLETED_AT: "" },
  };
  for (const [label, envExtra] of Object.entries(cases)) {
    assertEscalatedAsBefore(
      await runEscalation({ runs: success, envExtra }),
      label,
    );
  }
});

test("a second unblock at the same head after a deferral escalates and labels", async () => {
  const live = [pipelineRun(2, "pull_request", "in_progress", null)];
  const first = await runEscalation({ runs: live });
  assertNoEscalation(first);
  const sticky = {
    id: 41,
    user: { login: "github-actions[bot]", type: "Bot" },
    body: first.posted[0].body,
  };
  const second = await runEscalation({
    runs: live,
    existingComments: [sticky],
  });
  assertEscalatedAsBefore(second, "after a deferral");
  assert.equal(second.posted[0].comment_id, 41);
  assert.ok(
    second.posted[0].body.includes(
      `<!-- factory-unblock-deferred: run=2 head=${HEAD} -->`,
    ),
  );
  const forged = await runEscalation({
    runs: live,
    existingComments: [{ ...sticky, user: { login: "someone", type: "User" } }],
  });
  assertNoEscalation(forged);
  const otherHead = await runEscalation({
    runs: live,
    existingComments: [
      { ...sticky, body: sticky.body.replaceAll(HEAD, OTHER_HEAD) },
    ],
  });
  assertNoEscalation(otherHead);
});

test("the deferral marker survives an unrendered sticky comment", async () => {
  const live = [pipelineRun(2, "pull_request", "in_progress", null)];
  const result = await runEscalation({ runs: live, render: false });
  assertNoEscalation(result);
  const second = await runEscalation({
    runs: live,
    existingComments: [
      {
        id: 42,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: result.posted[0].body,
      },
    ],
  });
  assertEscalatedAsBefore(second, "after a fallback-only deferral");
});

test("the fallback comment sanitizer leaves no comment delimiter", () => {
  const nested = `<<!--!-- factory-unblock-deferred: run=1 head=${HEAD} --<!-->`;
  const out = sanitizeFallback(nested, 500);
  assert.ok(!out.includes("<"), out);
  assert.equal(sanitizeFallback("a <!-- b --> c", 500), "a &lt;!-- b --> c");
});

test("a nested comment delimiter in the agent summary plants no marker in the fallback body", async () => {
  const nested = `<<!--!-- factory-unblock-round: 9 head=${OTHER_HEAD} --<!--> <<!--!-- factory-unblock-deferred: run=1 head=${OTHER_HEAD} --<!-->`;
  const result = await runEscalation({
    agentSummary: nested,
    checks: [gateCheck(["README.md is too long"], "Lint")],
    render: false,
  });
  assertEscalatedAsBefore(result, "nested delimiter");
  assert.doesNotMatch(result.posted[0].body, /<!--[^>]*c{40}/u);
  assert.ok(
    result.posted[0].body.includes("&lt;&lt;!--!-- factory-unblock-round: 9"),
  );
});

test("the deferral note names a non-default gate check", async () => {
  const result = await runEscalation({
    runs: [pipelineRun(2, "pull_request", "in_progress", null)],
    checks: [gateCheck(MISSING_VERDICT_MESSAGES, "Required Checks")],
    envExtra: { GATE_CHECK_NAME: "Required Checks" },
  });
  assert.equal(result.stage["unblock-status"], "deferred");
  assert.match(
    result.notices[0],
    /If that pipeline run is cancelled, re-run Required Checks on this head\./u,
  );
});

test("a failed run lookup escalates as before", async () => {
  const result = await runEscalation({
    listRuns: async () => {
      throw new Error("HTTP 503");
    },
  });
  assertEscalatedAsBefore(result, "lookup error");
});

test("a failure other than a missing pipeline verdict escalates without reading pipeline runs", async () => {
  const live = [pipelineRun(2, "pull_request", "in_progress", null)];
  const cases = {
    "a contract failure in the gate check": {
      checks: [
        gateCheck([
          ...MISSING_VERDICT_MESSAGES,
          "ci-status: the pull-request contract or the draft policy failed; see the step above.",
        ]),
      ],
    },
    "a lanes verdict that failed": {
      checks: [
        gateCheck([
          SKIPPED_LINE,
          `no successful ci-lanes status on ${HEAD}; the lanes verdict is failure (https://github.com/${REPO}/actions/runs/9); fix the failing lane.`,
        ]),
      ],
    },
    "a missing lanes status with no pipeline verdict line": {
      checks: [gateCheck([EXIT_LINE, LANES_PENDING_LINE])],
    },
    "a verdict line for another head": {
      checks: [gateCheck([SKIPPED_LINE.replace(HEAD, OTHER_HEAD)])],
    },
    "a verdict line for another workflow": {
      checks: [
        gateCheck([SKIPPED_LINE.replace(WF, ".github/workflows/x.yml")]),
      ],
    },
    "the same lines in another failing check": {
      checks: [
        gateCheck(MISSING_VERDICT_MESSAGES),
        gateCheck(MISSING_VERDICT_MESSAGES, "Lint"),
      ],
    },
    "a job log line beside the gate lines": {
      checks: [
        {
          ...gateCheck(MISSING_VERDICT_MESSAGES),
          rawLog: "##[error]npm test failed",
        },
      ],
    },
    "a truncated excerpt": {
      checks: [gateCheck(Array(15).fill(SKIPPED_LINE))],
    },
    "a context for another head": { contextExtra: { headSha: OTHER_HEAD } },
    "a review finding": {
      contextExtra: { reviewFindings: [{ message: "fix this" }] },
    },
    "an unresolved thread": {
      contextExtra: { unresolvedThreads: [{ id: "PRRT_1" }] },
    },
    "an exported patch": { patchName: "unblock.patch" },
  };
  for (const [label, options] of Object.entries(cases)) {
    const result = await runEscalation({ runs: live, ...options });
    assert.equal(result.stage["unblock-status"], "needs-human", label);
    assert.equal(result.stage["needs-human-label"], "true", label);
    assert.deepEqual(result.labels[0]?.labels, ["needs-human"], label);
    assert.deepEqual(result.runQueries, [], label);
  }
});
