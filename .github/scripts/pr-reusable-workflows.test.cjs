"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const REVIEW_OUTPUTS = ["proceed", "reason", "pr-number", "head-sha", "pr-author", "head-ref"];

const PR_REUSABLE_WORKFLOWS = [
  {
    file: "pr-check-contract-reusable.yml",
    jobId: "pr-check-contract",
    uses: "$/.github/actions/pr-require-checks/check-pr-contract",
    outputs: ["contract", "draft"],
    emptyLock: true,
  },
  {
    file: "pr-check-contract-private-callers.yml",
    jobId: "check-private-callers",
    uses: "$/.github/actions/check-private-callers",
    outputs: [],
    emptyLock: false,
  },
  {
    file: "pr-review-resolve-trigger.yml",
    jobId: "resolve-review-trigger",
    uses: "$/.github/actions/resolve-pr-review-trigger",
    outputs: [...REVIEW_OUTPUTS, "traceparent"],
    emptyLock: true,
  },
  {
    file: "pr-require-checks-detect-changes.yml",
    jobId: "detect-changes",
    uses: "$/.github/actions/detect-changes",
    outputs: ["results", "skipped"],
    emptyLock: false,
  },
  {
    file: "pr-require-checks-report-status.yml",
    jobId: "report-ci-status",
    uses: "$/.github/actions/pr-require-checks/report-ci-status",
    outputs: ["draft"],
    emptyLock: true,
  },
  {
    file: "pr-require-checks-review-verdict.yml",
    jobId: "require-review-verdict",
    uses: "$/.github/actions/pr-require-checks/require-review-verdict",
    outputs: ["verdict", "provenance", "run-url"],
    emptyLock: true,
  },
];

test("PR reusable workflows enforce <= 7 inputs, $/ action refs, zero comments, and empty actions.lock entries", () => {
  const lockText = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/actions.lock"), "utf8");
  for (const spec of PR_REUSABLE_WORKFLOWS) {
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
    if (spec.emptyLock) {
      assert.ok(
        lockText.includes(`'.github/workflows/${spec.file}': []`),
        `actions.lock must record empty dependency list for ${spec.file}`,
      );
    } else {
      assert.ok(
        lockText.includes(`'.github/workflows/${spec.file}':`),
        `actions.lock must record dependency entry for ${spec.file}`,
      );
    }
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
const PR_RUN = { actor: "octocat", from: "o/r", event: "pull_request", conclusion: "success" };

function startedJobs({
  eventName,
  run,
  enabled = "true",
  ref,
  defaultBranch,
  lanesEnabled = "true",
  repoEnabled = "true",
}) {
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
  if (defaultBranch !== undefined) event.repository = { default_branch: defaultBranch };
  const contexts = {
    github: { event_name: eventName, repository: "o/r", ref, event },
    vars: {
      AUTOMATION_LANES_ENABLED: lanesEnabled,
      AUTOMATION_LANES_REPO_ENABLED: repoEnabled,
      DEPENDABOT_REVIEW_ENABLED: enabled,
    },
  };
  return Object.keys(TRIGGER.jobs).filter((id) => evaluate(TRIGGER.jobs[id].if, contexts));
}

test("the version bump workflow never queues a pull request itself, because github.token starts no merge_group run", () => {
  const file = path.join(REPO_ROOT, ".github/workflows/pr-automerge-version-bump.yml");
  const { on, permissions, jobs } = parseWorkflow(fs.readFileSync(file, "utf8"));
  assert.equal(on.workflow_call.secrets, undefined);
  assert.deepEqual(permissions, {});
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job.permissions, undefined, name);
    for (const step of job.steps) {
      assert.match(step.run ?? "", /^echo "::notice::[^"$`]*"$/u, step.name);
    }
  }
});

test("review callers supply PR details and ready policy only", () => {
  assert.deepEqual(
    new Set(Object.keys(TRIGGER.on.workflow_call.inputs)),
    new Set(["pr-number", "head-sha", "require-checks-for-ready"]),
  );
});

test("each trigger starts only its own resolve job, and any other run starts no runner", () => {
  const defaultDispatch = {
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    defaultBranch: "main",
  };
  const cases = [
    [{ eventName: "pull_request" }, ["resolve-review-trigger"]],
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
    [{ ...defaultDispatch, ref: "refs/heads/feat" }, []],
    [{ ...defaultDispatch, eventName: "push" }, []],
    [{ ...defaultDispatch, lanesEnabled: "false" }, []],
    [{ ...defaultDispatch, repoEnabled: "false" }, []],
    [defaultDispatch, ["resolve-dispatch-review"]],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(startedJobs(input), expected, JSON.stringify(input));
  }
});

test("resolve jobs hold only read permissions needed for trigger gating, and Dependabot reads its own switch", () => {
  const {
    "resolve-review-trigger": review,
    "resolve-workflow-run-review": workflowRunReview,
    "resolve-dependabot-review": dependabot,
  } = TRIGGER.jobs;
  for (const job of [review, workflowRunReview]) {
    assert.deepEqual(job.permissions, { actions: "read", "pull-requests": "read" });
    assert.equal(job.steps.length, 1);
    assert.deepEqual(job.steps[0].with, {
      "event-name": `\${{ github.event_name }}`,
      token: `\${{ github.token }}`,
    });
  }
  assert.deepEqual(dependabot.permissions, { actions: "read", "pull-requests": "read" });
  assert.equal(dependabot.steps.length, 1);
  assert.deepEqual(dependabot.steps[0].with, {
    "event-name": `\${{ github.event_name }}`,
    "dependabot-review-enabled": `\${{ vars.DEPENDABOT_REVIEW_ENABLED }}`,
    token: `\${{ github.token }}`,
  });
});

test("resolve-dispatch-review checks human trust and lane switches before resolving the PR", () => {
  const job = TRIGGER.jobs["resolve-dispatch-review"];
  assert.ok(job, "missing resolve-dispatch-review job");
  assert.deepEqual(job.permissions, { actions: "read", "pull-requests": "read" });
  assert.equal(job["cache-mode"], "none");
  assert.equal(job.env.API_BUDGET_TOKEN, "github-token");
  assert.deepEqual(
    job.steps.map((step) => step.uses),
    [
      "$/.github/actions/setup-pinned-node",
      "$/.github/actions/download-standards",
      "$/.github/actions/check-trusted-trigger",
      "$/.github/actions/check-kill-switch",
      "$/.github/actions/resolve-pr-review-trigger",
      "$/.github/actions/report-api-budget",
    ],
  );
  const [setup, , gate, switches, resolve] = job.steps;
  assert.equal(setup.if, `\${{ !cancelled() && runner.environment == 'self-hosted' }}`);
  assert.equal(gate.id, "gate");
  assert.equal(gate.env.REQUIRE_PR, "false");
  assert.equal(gate.env.REQUIRE_KIND, "human");
  assert.equal(gate.with["options-json"], '{"config-path":""}');
  assert.equal(switches.id, "switches");
  for (const [outputs, proceed, reason] of [
    [{ proceed: "true", reason: "ok" }, "true", "ok"],
    [{ proceed: "false", reason: "untrusted-actor" }, "false", "untrusted-actor"],
    [{ proceed: "", reason: "" }, "false", "trigger-not-verified"],
    [{}, "false", "trigger-not-verified"],
  ]) {
    const steps = { gate: { outputs } };
    assert.equal(evaluate(switches.with["gate-proceed"], { steps }), proceed);
    assert.equal(evaluate(switches.with["gate-reason"], { steps }), reason);
  }
  assert.equal(resolve.if, `\${{ steps.switches.outputs.proceed == 'true' }}`);
  assert.deepEqual(resolve.with, {
    "event-name": `\${{ github.event_name }}`,
    "verify-proceed": `\${{ steps.switches.outputs.proceed }}`,
    "pr-number": `\${{ inputs.pr-number }}`,
    "head-sha": `\${{ inputs.head-sha }}`,
    token: `\${{ github.token }}`,
  });

  const steps = {
    gate: { outputs: { traceparent: "trace" } },
    switches: { outputs: { proceed: "false", reason: "untrusted-actor" } },
  };
  assert.equal(evaluate(resolve.if, { steps }), false);
  assert.equal(evaluate(job.outputs.proceed, { steps }), "false");
  assert.equal(evaluate(job.outputs.reason, { steps }), "untrusted-actor");
  assert.equal(evaluate(job.outputs.traceparent, { steps }), "trace");
});

test("the outputs come from whichever resolve job ran", () => {
  const { outputs } = TRIGGER.on.workflow_call;
  for (const name of REVIEW_OUTPUTS) {
    for (const id of [
      "resolve-review-trigger",
      "resolve-workflow-run-review",
      "resolve-dependabot-review",
      "resolve-dispatch-review",
    ]) {
      const jobs = { [id]: { outputs: { [name]: "x" } } };
      assert.equal(evaluate(outputs[name].value, { jobs }), "x", `${id}: ${name}`);
    }
  }
  const jobs = { "resolve-dispatch-review": { outputs: { traceparent: "trace" } } };
  assert.equal(evaluate(outputs.traceparent.value, { jobs }), "trace");
});

test("triage-work-item.yml exposes direct investigation handoff outputs for collapsed triage callers", () => {
  const triage = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/triage-work-item.yml"), "utf8"),
  );
  const outputs = triage.on?.workflow_call?.outputs ?? {};
  for (const name of [
    "issue-number",
    "investigation-command",
    "investigation-chain-allowed",
    "should-invoke-investigation",
    "traceparent",
  ]) {
    assert.ok(Object.hasOwn(outputs, name), `missing output ${name}`);
  }
  const invokeExpr = triage.jobs["apply-triage"].outputs["should-invoke-investigation"];
  assert.equal(
    evaluate(invokeExpr, {
      steps: {
        apply: {
          outputs: {
            "investigation-chain-allowed": "true",
            "investigation-command": "needs-exploration",
          },
        },
      },
    }),
    true,
  );
  assert.equal(
    evaluate(invokeExpr, {
      steps: {
        apply: {
          outputs: {
            "investigation-chain-allowed": "true",
            "investigation-command": "needs-research",
          },
        },
      },
    }),
    true,
  );
  assert.equal(
    evaluate(invokeExpr, {
      steps: {
        apply: {
          outputs: {
            "investigation-chain-allowed": "false",
            "investigation-command": "needs-exploration",
          },
        },
      },
    }),
    false,
  );
  assert.equal(
    evaluate(invokeExpr, {
      steps: {
        apply: { outputs: { "investigation-chain-allowed": "true", "investigation-command": "" } },
      },
    }),
    false,
  );
  const handoffStep = triage.jobs["apply-triage"].steps.find((step) => step.id === "handoff");
  assert.equal(
    evaluate(handoffStep.if, {
      steps: { apply: { outputs: { "investigation-chain-allowed": "true" } } },
      needs: { "resolve-config": { outputs: { "skip-handoff-artifact": "true" } } },
    }),
    false,
  );
  assert.equal(
    evaluate(handoffStep.if, {
      steps: { apply: { outputs: { "investigation-chain-allowed": "true" } } },
      needs: { "resolve-config": { outputs: { "skip-handoff-artifact": "false" } } },
    }),
    true,
  );
});
