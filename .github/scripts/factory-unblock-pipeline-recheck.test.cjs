"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HEAD = "b".repeat(40);
const MISSING_VERDICT_EXCERPT = [
  `[failure] ${HEAD}: .github/workflows/factory-pr-pipeline.yml completed with conclusion 'skipped'; refusing merge.`,
  `[failure] no successful ci-lanes status on ${HEAD}; if a full run on this SHA is in flight, its ci-status check supersedes this one; otherwise re-run the full workflow.`,
].join("\n");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  return parseWorkflow(fs.readFileSync(file, "utf8"));
}

function pipelineRun(id, event, status, conclusion) {
  return { id, event, status, conclusion, head_sha: HEAD };
}

async function runEscalation({ runs, excerpt = MISSING_VERDICT_EXCERPT }) {
  const doc = readWorkflow("factory-pr-pipeline-unblock.yml");
  const job = doc.jobs["publish-unblock"];
  const stageStep = job.steps.find((s) => s.id === "stage-publish");
  const publishStep = job.steps.find((s) => s.id === "publish");
  const { formatUnblockRoundMarker, renderUnblockStickyComment } = await import(
    pathToFileURL(path.join(REPO_ROOT, "packages/factory-core/src/index.mjs"))
      .href
  );
  const marker = formatUnblockRoundMarker({ round: 1, headSha: HEAD });
  const dir = makeTemporaryDirectory("unblock-pipeline-recheck-");
  const contextFile = path.join(dir, "context.json");
  const commentPayload = path.join(dir, "comment-payload.json");
  const commentOut = path.join(dir, "comment.md");
  fs.writeFileSync(
    contextFile,
    JSON.stringify({
      headSha: HEAD,
      failingChecks: [{ name: "CI Status", conclusion: "failure", excerpt }],
      reviewFindings: [],
      unresolvedThreads: [],
    }),
  );
  fs.writeFileSync(
    path.join(dir, "unblock-output.json"),
    JSON.stringify({
      status: "needs-human",
      summary: "CI never ran on this commit.",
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
    paginate: async () => [],
    rest: {
      actions: {
        listWorkflowRuns: async (req) => {
          runQueries.push(req);
          return { data: { workflow_runs: runs } };
        },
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
      PR_NUMBER: "22165",
      ELIGIBLE: "true",
      EVAL_STATUS: "eligible",
      SHOULD_ESCALATE: "false",
      ROUND: "1",
      MAX_ROUNDS: "3",
      REASON: "admitted for unblock round 1 of 3",
      MARKER: marker,
      ARTIFACT_NAME: "unblock-output.json",
      PATCH_NAME: "",
      AGENT_OUTCOME: "success",
      OUTPUT_DIR: dir,
      MINT_OUTCOME: "skipped",
      PUSH_OUTCOME: "skipped",
      OLD_HEAD_SHA: HEAD,
      CONTEXT_FILE: contextFile,
      PIPELINE_WORKFLOW: "factory-pr-pipeline.yml",
      RESOLVED_THREAD_COUNT: "0",
      COMMENT_PAYLOAD: commentPayload,
      COMMENT_OUT: commentOut,
      SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
    },
  });
  if (fs.existsSync(commentPayload)) {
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
      PR_NUMBER: "22165",
      UNBLOCK_STATUS: stage["unblock-status"],
      UNBLOCK_SUMMARY: stage["unblock-summary"],
      ROUND: "1",
      MAX_ROUNDS: "3",
      MARKER: stage["round-marker"],
      PUSH_FAILURE_MARKER: stage["push-failure-marker"],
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

function assertNoEscalation(result) {
  assert.equal(result.stage["unblock-status"], "deferred");
  assert.equal(result.stage["needs-human-label"], "false");
  assert.equal(result.stage["should-post"], "false");
  assert.equal(result.stage["round-marker"], "");
  assert.deepEqual(result.labels, []);
  assert.deepEqual(result.posted, []);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], /next required-checks run decides/u);
  assert.equal(result.summary.metrics.unblockStatus, "deferred");
}

test("publish-unblock can read the pipeline runs and the unblock context", () => {
  const job = readWorkflow("factory-pr-pipeline-unblock.yml").jobs[
    "publish-unblock"
  ];
  assert.equal(job.permissions.actions, "read");
  const stageStep = job.steps.find((s) => s.id === "stage-publish");
  assert.equal(
    stageStep.env.CONTEXT_FILE,
    `\${{ runner.temp }}/factory-unblock-context/context.json`,
  );
  assert.equal(
    stageStep.env.PIPELINE_WORKFLOW,
    `\${{ inputs.pipeline-workflow }}`,
  );
});

test("a queued or running pull_request pipeline run at the head withholds the escalation", async () => {
  for (const status of ["queued", "in_progress"]) {
    const result = await runEscalation({
      runs: [
        pipelineRun(1, "pull_request_target", "completed", "skipped"),
        pipelineRun(2, "pull_request", status, null),
      ],
    });
    assertNoEscalation(result);
    assert.deepEqual(result.runQueries, [
      {
        owner: "acme",
        repo: "demo",
        workflow_id: "factory-pr-pipeline.yml",
        head_sha: HEAD,
        event: "pull_request",
        per_page: 30,
      },
    ]);
  }
});

test("a successful pull_request pipeline run at the head withholds the escalation", async () => {
  const result = await runEscalation({
    runs: [pipelineRun(3, "pull_request", "completed", "success")],
  });
  assertNoEscalation(result);
  assert.match(result.notices[0], /run 3 for bbbbbbbbbbbb succeeded/u);
});

test("only a skipped or failed pipeline run at the head escalates as before", async () => {
  for (const runs of [
    [pipelineRun(1, "pull_request_target", "completed", "skipped")],
    [pipelineRun(4, "pull_request", "completed", "failure")],
    [pipelineRun(5, "pull_request_target", "completed", "success")],
    [
      {
        ...pipelineRun(6, "pull_request", "in_progress", null),
        head_sha: "c".repeat(40),
      },
    ],
    [],
  ]) {
    const result = await runEscalation({ runs });
    assert.equal(result.stage["unblock-status"], "needs-human");
    assert.equal(result.stage["needs-human-label"], "true");
    assert.equal(result.stage["round-marker"], result.marker);
    assert.deepEqual(result.labels[0].labels, ["needs-human"]);
    assert.equal(result.posted.length, 1);
    assert.ok(result.posted[0].body.includes(result.marker));
    assert.deepEqual(result.notices, []);
  }
});

test("a failure other than a missing pipeline verdict escalates without reading pipeline runs", async () => {
  const result = await runEscalation({
    runs: [pipelineRun(2, "pull_request", "in_progress", null)],
    excerpt: "README.md:3 [failure] Lint: Line too long",
  });
  assert.equal(result.stage["unblock-status"], "needs-human");
  assert.equal(result.stage["needs-human-label"], "true");
  assert.deepEqual(result.labels[0].labels, ["needs-human"]);
  assert.deepEqual(result.runQueries, []);
});
