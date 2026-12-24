"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

const WAVE1_REUSABLES = [
  {
    file: "pr-check-contract-reusable.yml",
    jobId: "pr-check-contract",
    uses: "$/.github/actions/pr-require-checks/check-pr-contract",
    outputs: ["contract", "draft"],
  },
  {
    file: "pr-review-resolve-trigger.yml",
    jobId: "resolve-review-trigger",
    uses: "$/.github/actions/resolve-pr-review-trigger",
    outputs: ["proceed", "reason", "pr-number", "head-sha", "pr-author", "head-ref"],
  },
  {
    file: "pr-require-checks-report-status.yml",
    jobId: "report-ci-status",
    uses: "$/.github/actions/pr-require-checks/report-ci-status",
    outputs: ["draft"],
  },
];

test("Wave 1 reusable workflows enforce <= 7 inputs, $/ action refs, zero comments, and empty actions.lock entries", () => {
  const lockText = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/actions.lock"), "utf8");
  for (const spec of WAVE1_REUSABLES) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", spec.file), "utf8");
    assert.doesNotMatch(raw, /^\s*#/mu, `${spec.file} must have zero comments`);
    assert.doesNotMatch(raw, /\bfromJSON\s*\(/iu, `${spec.file} must not use fromJSON`);
    const wf = parseWorkflow(raw);
    const inputs = Object.keys(wf.on?.workflow_call?.inputs ?? {});
    assert.ok(inputs.length <= 7, `${spec.file} has ${inputs.length} inputs (max 7)`);
    const outputs = Object.keys(wf.on?.workflow_call?.outputs ?? {});
    for (const outputName of spec.outputs) {
      assert.ok(outputs.includes(outputName), `${spec.file} must expose output ${outputName}`);
    }
    const job = wf.jobs?.[spec.jobId];
    assert.ok(job, `${spec.file} must define job ${spec.jobId}`);
    assert.equal(job.steps?.length, 1);
    assert.equal(job.steps[0].uses, spec.uses);
    assert.ok(
      lockText.includes(`'.github/workflows/${spec.file}': []`),
      `actions.lock must record empty dependency list for ${spec.file}`,
    );
  }
});

const TRIGGER = parseWorkflow(
  fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/pr-review-resolve-trigger.yml"), "utf8"),
);
const DEPENDABOT_RUN = {
  actor: "dependabot[bot]",
  from: "o/r",
  event: "pull_request",
  conclusion: "success",
};
const PR_RUN = {
  actor: "octocat",
  from: "o/r",
  event: "pull_request",
  conclusion: "success",
};

function startedJobs({ eventName, proceed = "", run, enabled = "true" }) {
  const event = run
    ? {
        workflow_run: {
          actor: { login: run.actor },
          head_repository: { full_name: run.from },
          event: run.event ?? "",
          conclusion: run.conclusion ?? "",
        },
      }
    : {};
  const contexts = {
    github: { event_name: eventName, repository: "o/r", event },
    inputs: { "verify-proceed": proceed },
    vars: { DEPENDABOT_REVIEW_ENABLED: enabled },
  };
  return Object.keys(TRIGGER.jobs).filter((id) => evaluate(TRIGGER.jobs[id].if, contexts));
}

test("each trigger starts only its own resolve job, and any other run starts no runner", () => {
  const cases = [
    [{ eventName: "pull_request" }, ["resolve-review-trigger"]],
    [{ eventName: "workflow_dispatch", proceed: "true" }, ["resolve-review-trigger"]],
    [{ eventName: "workflow_dispatch" }, []],
    [{ eventName: "workflow_run", run: DEPENDABOT_RUN }, ["resolve-dependabot-review"]],
    [
      { eventName: "workflow_run", run: { ...DEPENDABOT_RUN, conclusion: "" } },
      ["resolve-dependabot-review"],
    ],
    [{ eventName: "workflow_run", run: { ...DEPENDABOT_RUN, from: "fork/r" } }, []],
    [{ eventName: "workflow_run", run: DEPENDABOT_RUN, enabled: "" }, []],
    [{ eventName: "workflow_run", run: PR_RUN }, ["resolve-workflow-run-review"]],
    [{ eventName: "workflow_run", run: { ...PR_RUN, conclusion: "failure" } }, []],
    [{ eventName: "workflow_run", run: { ...PR_RUN, conclusion: "" } }, []],
    [{ eventName: "workflow_run", run: { ...PR_RUN, event: "merge_group" } }, []],
    [{ eventName: "workflow_run", run: { ...PR_RUN, event: "schedule" } }, []],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(startedJobs(input), expected, JSON.stringify(input));
  }
});

test("only the workflow_run jobs may read workflow runs, and Dependabot reads the repository's own switch", () => {
  const {
    "resolve-review-trigger": review,
    "resolve-workflow-run-review": workflowRunReview,
    "resolve-dependabot-review": dependabot,
  } = TRIGGER.jobs;
  assert.deepEqual(review.permissions, { "pull-requests": "read" });
  assert.deepEqual(workflowRunReview.permissions, { actions: "read", "pull-requests": "read" });
  assert.equal(workflowRunReview.steps.length, 1);
  assert.deepEqual(workflowRunReview.steps[0].with, {
    "event-name": `\${{ github.event_name }}`,
    token: `\${{ github.token }}`,
  });
  assert.deepEqual(dependabot.permissions, { actions: "read", "pull-requests": "read" });
  assert.equal(dependabot.steps.length, 1);
  assert.deepEqual(dependabot.steps[0].with, {
    "event-name": `\${{ github.event_name }}`,
    "dependabot-review-enabled": `\${{ vars.DEPENDABOT_REVIEW_ENABLED }}`,
    token: `\${{ github.token }}`,
  });
});

test("the outputs come from whichever resolve job ran", () => {
  for (const [name, { value }] of Object.entries(TRIGGER.on.workflow_call.outputs)) {
    for (const id of [
      "resolve-review-trigger",
      "resolve-workflow-run-review",
      "resolve-dependabot-review",
    ]) {
      const jobs = { [id]: { outputs: { [name]: "x" } } };
      assert.equal(evaluate(value, { jobs }), "x", `${id}: ${name}`);
    }
  }
});
