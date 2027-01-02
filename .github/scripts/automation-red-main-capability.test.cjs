"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { git, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

require("./use-text-rules-fixture.cjs");

const CAPABILITY = "recover-red-main";
const CONTEXT = { repo: { owner: "melodic-software", repo: "demo" } };
const GATE = {
  workflow_id: 77,
  path: ".github/workflows/pr-require-checks.yml",
  head_branch: "main",
};
const RUN_EVENTS = ["push", "schedule"];

const BROKER = { BROKER_URL: "https://broker.example.invalid", BROKER_AUDIENCE: "lanes" };

const loadOps = () =>
  import(pathToFileURL(path.join(__dirname, "automation-red-main-ops.mjs")).href);

function makeRepository(config, configPath = "automation.json") {
  const directory = makeTemporaryDirectory("red-main-capability-");
  git(directory, "init", "-b", "main");
  if (config !== undefined) writeFiles(directory, { [configPath]: JSON.stringify(config) });
  git(directory, "add", ".");
  git(directory, "commit", "--allow-empty", "-m", "base (#1)");
  return { directory, sha: git(directory, "rev-parse", "HEAD") };
}

function makeRuntime(
  { directory, sha },
  event,
  conclusion,
  { env = {}, hasOpenIssue = true } = {},
) {
  const run = {
    ...GATE,
    id: 1,
    name: "PR Require Checks",
    event,
    head_sha: sha,
    conclusion,
    run_attempt: 1,
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  };
  const outputs = {};
  const notices = [];
  const calls = [];
  const openIssue = {
    number: 7,
    title: "red",
    created_at: "2026-01-01T00:00:00Z",
    body: `<!-- red-main-demotion sha=${sha} -->`,
  };
  const record = (name, data) => async () => {
    calls.push(name);
    return { data };
  };
  return {
    outputs,
    notices,
    calls,
    runtime: {
      context: CONTEXT,
      core: {
        notice: (message) => notices.push(message),
        setOutput: (key, value) => {
          outputs[key] = value;
        },
      },
      env: {
        STANDARDS_DIR: process.env.STANDARDS_DIR,
        REPO_DIR: directory,
        AUTOMATION_CONFIG_PATH: "automation.json",
        BASE_BRANCH: "main",
        WORKFLOW_NAME: "PR Require Checks",
        RUN_ID: "1",
        HEAD_SHA: sha,
        ...env,
      },
      github: {
        paginate: async (list, params) => (await list(params)).data,
        rest: {
          actions: {
            getWorkflowRun: async ({ run_id }) => {
              calls.push("get-run");
              return { data: run_id === run.id ? run : null };
            },
            listWorkflowRuns: async (query) => {
              calls.push("list-runs");
              const workflow_runs = [run].filter(
                (r) =>
                  r.event === query.event &&
                  (query.status !== "success" || r.conclusion === "success"),
              );
              return { data: { workflow_runs } };
            },
            listJobsForWorkflowRunAttempt: record("list-jobs", { jobs: [] }),
          },
          issues: {
            listForRepo: record("list-issues", hasOpenIssue ? [openIssue] : []),
            create: record("create-issue", { number: 8 }),
            createComment: record("comment", {}),
            update: record("close-issue", {}),
          },
        },
      },
    },
  };
}

const DISABLED = { schemaVersion: 1, capabilities: { [CAPABILITY]: { enabled: false } } };

const ACTIVE_CONFIGS = [
  ["true", { schemaVersion: 1, capabilities: { [CAPABILITY]: { enabled: true } } }],
  [
    "missing from the capability",
    { schemaVersion: 1, capabilities: { [CAPABILITY]: { allowedEffects: ["read-only"] } } },
  ],
  [
    "missing because only another capability is disabled",
    { schemaVersion: 1, capabilities: { "merge-pull-request": { enabled: false } } },
  ],
  ["missing because there is no capabilities section", { schemaVersion: 1 }],
  ["missing because there is no automation.json", undefined],
];

for (const [event, configPath] of RUN_EVENTS.flatMap((event) =>
  ["automation.json", ".github/automation.json", "ci/custom.json"].map((configPath) => [
    event,
    configPath,
  ]),
)) {
  test(`recovery of a ${event} run stops without any GitHub call when ${configPath} disables the capability`, async () => {
    const ops = await loadOps();
    const repository = makeRepository(DISABLED, configPath);
    const env = {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      AUTOMATION_CONFIG_PATH: configPath.startsWith("ci/") ? configPath : "automation.json",
    };
    const notice = `Red-main recovery skipped: capabilities.recover-red-main.enabled is false in ${configPath} on the default branch.`;

    const assess = makeRuntime(repository, event, "failure", { env });
    await ops.assessRedMainRecovery(assess.runtime);
    assert.deepEqual(assess.calls, []);
    assert.deepEqual(assess.notices, [notice]);
    assert.equal(assess.outputs["should-revert"], "false");
    assert.equal(assess.outputs.decision, "none");

    const close = makeRuntime(repository, event, "success", { env });
    await ops.closeClearedRedMainIssues(close.runtime);
    assert.deepEqual(close.calls, []);
    assert.deepEqual(close.notices, [notice]);
    assert.equal(close.outputs.evidence, undefined);
  });
}

for (const [event, label, config] of RUN_EVENTS.flatMap((event) =>
  ACTIVE_CONFIGS.map((active) => [event, ...active]),
)) {
  test(`recovery of a ${event} run starts when the capability switch is ${label}`, async () => {
    const ops = await loadOps();
    const repository = makeRepository(config);

    const assess = makeRuntime(repository, event, "failure", { env: BROKER, hasOpenIssue: false });
    await ops.assessRedMainRecovery(assess.runtime);
    assert.ok(assess.calls.includes("list-jobs"));
    assert.ok(assess.calls.includes("create-issue"));
    assert.deepEqual(assess.notices, []);
    assert.equal(assess.outputs.decision, "fix-forward");

    const close = makeRuntime(repository, event, "success");
    await ops.closeClearedRedMainIssues(close.runtime);
    assert.ok(close.calls.includes("close-issue"));
    assert.deepEqual(close.notices, []);
    assert.equal(close.outputs.evidence, "complete");
  });
}

async function assessRevertibleCulprit(attempt, env) {
  const { assessRedMainRecovery } = await loadOps();
  const { directory, sha: greenSha } = makeRepository();
  fs.writeFileSync(path.join(directory, "b.txt"), "regression\n");
  git(directory, "add", ".");
  git(directory, "commit", "-m", "regression (#2)");
  const redSha = git(directory, "rev-parse", "HEAD");

  const { runtime, outputs } = makeRuntime({ directory, sha: redSha }, "push", "failure", {
    env,
    hasOpenIssue: false,
  });
  const run = {
    ...GATE,
    name: "PR Require Checks",
    event: "push",
    run_attempt: attempt,
    created_at: "2026-01-02T00:00:00Z",
  };
  const jobs = [{ id: 1, name: "Unit Tests", conclusion: "failure" }];
  const issues = [];
  const { rest } = runtime.github;
  const runs = [
    { ...run, id: 1, head_sha: redSha, conclusion: "failure" },
    { ...run, id: 2, head_sha: greenSha, conclusion: "success" },
  ];
  rest.actions.getWorkflowRun = async () => ({ data: runs[0] });
  rest.actions.getWorkflowRunAttempt = async () => ({ data: { ...runs[0], run_attempt: 1 } });
  rest.actions.listWorkflowRuns = async ({ event, status }) => ({
    data: {
      workflow_runs:
        event === "push" ? runs.filter((r) => status !== "success" || r.conclusion === status) : [],
    },
  });
  rest.actions.listJobsForWorkflowRunAttempt = async () => ({ data: { jobs } });
  rest.pulls = { list: async () => ({ data: [] }) };
  runtime.github.paginate = async (list, params, mapPage = ({ data }) => data) =>
    mapPage(await list(params), () => {});
  rest.issues.create = async (issue) => {
    issues.push(issue.body);
    return { data: { number: 8 } };
  };
  await assessRedMainRecovery(runtime);
  assert.equal(issues.length, 1);
  return { outputs, issue: issues[0] };
}

for (const [label, env] of [
  ["no broker", {}],
  ["no broker URL", { ...BROKER, BROKER_URL: "" }],
  ["no broker audience", { ...BROKER, BROKER_AUDIENCE: "" }],
]) {
  for (const attempt of [1, 2]) {
    test(`recovery asks for a fix in a new pull request with ${label} on attempt ${attempt}`, async () => {
      const { outputs, issue } = await assessRevertibleCulprit(attempt, env);
      assert.equal(outputs["should-revert"], "false");
      assert.equal(outputs.decision, "fix-forward");
      assert.equal(outputs["revert-plan-json"], "");
      assert.match(
        issue,
        attempt === 1
          ? /`fix-forward` \(no re-run of the failed workflow completed\)/u
          : /`fix-forward` \(.*needs a fix in a new pull request/u,
      );
      assert.doesNotMatch(issue, /auto-revert/u);
    });
  }
}

test("recovery reverts a confirmed culprit when it has a broker", async () => {
  const unconfirmed = await assessRevertibleCulprit(1, BROKER);
  assert.equal(unconfirmed.outputs["should-revert"], "false");
  assert.match(
    unconfirmed.issue,
    /`fix-forward` \(awaiting rerun confirmation before auto-revert\)/u,
  );

  const confirmed = await assessRevertibleCulprit(2, BROKER);
  assert.equal(confirmed.outputs["should-revert"], "true");
  assert.match(confirmed.issue, /Recovery decision: `auto-revert`$/u);
});

test("recovery records the issue and reverts a confirmed culprit when the rules could not be downloaded", async () => {
  const { outputs, issue } = await assessRevertibleCulprit(2, { ...BROKER, STANDARDS_DIR: "" });
  assert.equal(outputs["should-revert"], "true");
  assert.match(issue, /^## Summary\n[^#]+\n## Motivation\n/mu);
  assert.match(JSON.parse(outputs["revert-plan-json"]).prBody, /^## Summary\n/mu);
});

test("evaluate-red-main-recovery reverts only when the payload says it can push", async () => {
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts")).href
  );
  const [baseGreenSha, sha] = ["1".repeat(40), "2".repeat(40)];
  const evaluate = async (payload) => {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-red-main-recovery",
      workspaceDir: makeTemporaryDirectory("red-main-command-"),
      payload: {
        baseGreenSha,
        range: [sha],
        statusesBySha: { [sha]: "red" },
        culprit: { sha, message: "feat: x (#2)", mergedAt: "2026-01-01T00:00:00Z" },
        nowIso: "2026-01-01T01:00:00Z",
        revertAppliesCleanly: true,
        ...payload,
      },
    });
    return [outputs["should-revert"], outputs.decision];
  };
  assert.deepEqual(await evaluate({ canPushRevert: true }), ["true", "auto-revert"]);
  assert.deepEqual(await evaluate({}), ["false", "fix-forward"]);
});

for (const conclusion of [
  "cancelled",
  "skipped",
  "neutral",
  "stale",
  "action_required",
  "success",
]) {
  test(`recovery files no issue for a run that concluded ${conclusion}`, async () => {
    const ops = await loadOps();
    const { runtime, outputs, notices, calls } = makeRuntime(makeRepository(), "push", conclusion);
    await ops.assessRedMainRecovery(runtime);
    assert.deepEqual(new Set(calls), new Set(["get-run"]));
    assert.deepEqual(notices, [
      `Red-main recovery skipped: run 1 did not fail (conclusion: ${conclusion}).`,
    ]);
    assert.equal(outputs["should-revert"], "false");
    assert.equal(outputs.decision, "none");
  });
}

for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
  test(`recovery files an issue for a run that concluded ${conclusion}`, async () => {
    const ops = await loadOps();
    const { runtime, calls } = makeRuntime(makeRepository(), "push", conclusion, {
      hasOpenIssue: false,
    });
    await ops.assessRedMainRecovery(runtime);
    assert.ok(calls.includes("create-issue"));
  });
}

test("recovery still files an issue while a re-run of the failed run has no conclusion yet", async () => {
  const ops = await loadOps();
  const { runtime, outputs, notices, calls } = makeRuntime(makeRepository(), "push", null, {
    hasOpenIssue: false,
  });
  const { actions } = runtime.github.rest;
  const getRun = actions.getWorkflowRun;
  actions.getWorkflowRun = async (query) => {
    const { data } = await getRun(query);
    return { data: { ...data, run_attempt: 2 } };
  };
  await ops.assessRedMainRecovery(runtime);
  assert.ok(calls.includes("create-issue"));
  assert.deepEqual(notices, []);
  assert.equal(outputs["should-revert"], "false");
});

test("another run of the commit that did not fail does not hide a failed run that GitHub does not list", async () => {
  const ops = await loadOps();
  const { runtime, calls } = makeRuntime(makeRepository(), "push", "cancelled", {
    hasOpenIssue: false,
  });
  runtime.env.RUN_ID = "99";
  await ops.assessRedMainRecovery(runtime);
  assert.ok(calls.includes("create-issue"));
});

test("recovery still files an issue when GitHub does not list the run", async () => {
  const ops = await loadOps();
  const { runtime, calls } = makeRuntime(makeRepository(), "push", "failure", {
    hasOpenIssue: false,
  });
  const { actions } = runtime.github.rest;
  actions.getWorkflowRun = async () => ({ data: null });
  actions.listWorkflowRuns = async () => ({ data: { workflow_runs: [] } });
  await ops.assessRedMainRecovery(runtime);
  assert.ok(calls.includes("create-issue"));
});

test("recovery fails before any GitHub call when automation.json is invalid", async () => {
  const ops = await loadOps();
  const repository = makeRepository({
    schemaVersion: 1,
    capabilities: { [CAPABILITY]: { enabled: "false" } },
  });
  const { runtime, calls } = makeRuntime(repository, "schedule", "failure");
  await assert.rejects(ops.assessRedMainRecovery(runtime), { name: "ConfigValidationError" });
  await assert.rejects(ops.closeClearedRedMainIssues(runtime), { name: "ConfigValidationError" });
  assert.deepEqual(calls, []);
});

test("recover-red-main.yml reads the capability from the default branch checkout and passes the broker to assess", () => {
  const workflow = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/recover-red-main.yml"), "utf8"),
  );
  const { steps } = workflow.jobs["assess-red-main"];
  const checkouts = flattenSteps(steps).filter((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.equal(checkouts.length, 1);
  assert.equal(steps[0], checkouts[0]);
  assert.match(checkouts[0].with.ref, /^\$\{\{ github\.event\.repository\.default_branch \}\}$/u);
  assert.equal(checkouts[0].with.repository, undefined);
  assert.equal(checkouts[0].with.path, undefined);
  const { env } = steps.find((step) => step.id === "assess");
  for (const [key, option] of [
    ["BROKER_URL", "broker-url"],
    ["BROKER_AUDIENCE", "broker-audience"],
  ]) {
    assert.equal(env[key], `\${{ steps.opts.outputs.${option} }}`);
  }
  for (const id of ["assess", "close-cleared"]) {
    assert.match(
      steps.find((step) => step.id === id).env.AUTOMATION_CONFIG_PATH,
      /^\$\{\{ steps\.opts\.outputs\.config-path \}\}$/u,
    );
  }
});
