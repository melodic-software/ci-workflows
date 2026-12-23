"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CAPABILITY = "recover-red-main";
const CONTEXT = { repo: { owner: "melodic-software", repo: "demo" } };
const RUN_EVENTS = ["push", "schedule"];

const loadOps = () =>
  import(
    pathToFileURL(path.join(__dirname, "automation-red-main-ops.mjs")).href
  );

function git(directory, ...args) {
  const result = spawnSync(
    "git",
    [
      "-C",
      directory,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function makeRepository(config, configPath = "automation.json") {
  const directory = makeTemporaryDirectory("red-main-capability-");
  git(directory, "init", "-b", "main");
  if (config !== undefined) {
    const file = path.join(directory, configPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config));
  }
  git(directory, "add", ".");
  git(directory, "commit", "--allow-empty", "-m", "base (#1)");
  return { directory, sha: git(directory, "rev-parse", "HEAD") };
}

function makeRuntime({ directory, sha }, event, conclusion, env = {}) {
  const outputs = {};
  const notices = [];
  const calls = [];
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
        REPO_DIR: directory,
        AUTOMATION_CONFIG_PATH: "automation.json",
        BASE_BRANCH: "main",
        WORKFLOW_NAME: "PR Require Checks",
        RUN_ID: "1",
        HEAD_SHA: sha,
        ...env,
      },
      github: {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (query) => {
              calls.push("list-runs");
              const workflow_runs = [
                {
                  id: 1,
                  name: "PR Require Checks",
                  event,
                  head_sha: sha,
                  conclusion,
                  run_attempt: 1,
                  updated_at: "2026-01-02T00:00:00Z",
                },
              ].filter((run) => run.event === query.event);
              return { data: { workflow_runs } };
            },
            listJobsForWorkflowRun: record("list-jobs", { jobs: [] }),
          },
          issues: {
            listForRepo: record("list-issues", [
              {
                number: 7,
                title: "red",
                created_at: "2026-01-01T00:00:00Z",
                body: `<!-- red-main-demotion sha=${sha} -->`,
              },
            ]),
            create: record("create-issue", { number: 8 }),
            createComment: record("comment", {}),
            update: record("close-issue", {}),
          },
        },
      },
    },
  };
}

const DISABLED = {
  schemaVersion: 1,
  capabilities: { [CAPABILITY]: { enabled: false } },
};

const ACTIVE_CONFIGS = [
  [
    "true",
    { schemaVersion: 1, capabilities: { [CAPABILITY]: { enabled: true } } },
  ],
  [
    "missing from the capability",
    {
      schemaVersion: 1,
      capabilities: { [CAPABILITY]: { allowedEffects: ["read-only"] } },
    },
  ],
  [
    "missing because only another capability is disabled",
    {
      schemaVersion: 1,
      capabilities: { "merge-pull-request": { enabled: false } },
    },
  ],
  ["missing because there is no capabilities section", { schemaVersion: 1 }],
  ["missing because there is no automation.json", undefined],
];

for (const [event, configPath] of RUN_EVENTS.flatMap((event) =>
  ["automation.json", ".github/automation.json", "ci/custom.json"].map(
    (configPath) => [event, configPath],
  ),
)) {
  test(`recovery of a ${event} run stops without any GitHub call when ${configPath} disables the capability`, async () => {
    const ops = await loadOps();
    const repository = makeRepository(DISABLED, configPath);
    const env = {
      AUTOMATION_CONFIG_PATH: configPath.startsWith("ci/")
        ? configPath
        : "automation.json",
    };
    const notice = `Red-main recovery skipped: capabilities.recover-red-main.enabled is false in ${configPath} on the default branch.`;

    const assess = makeRuntime(repository, event, "failure", env);
    await ops.assessRedMainRecovery(assess.runtime);
    assert.deepEqual(assess.calls, []);
    assert.deepEqual(assess.notices, [notice]);
    assert.equal(assess.outputs["should-revert"], "false");
    assert.equal(assess.outputs.decision, "none");

    const close = makeRuntime(repository, event, "success", env);
    await ops.closeClearedRedMainIssues(close.runtime);
    assert.deepEqual(close.calls, []);
    assert.deepEqual(close.notices, [notice]);
    assert.equal(close.outputs["closed-count"], "0");
  });
}

for (const [event, label, config] of RUN_EVENTS.flatMap((event) =>
  ACTIVE_CONFIGS.map((active) => [event, ...active]),
)) {
  test(`recovery of a ${event} run starts when the capability switch is ${label}`, async () => {
    const ops = await loadOps();
    const repository = makeRepository(config);

    const assess = makeRuntime(repository, event, "failure");
    assess.runtime.github.rest.issues.listForRepo = async () => ({ data: [] });
    await ops.assessRedMainRecovery(assess.runtime);
    assert.ok(assess.calls.includes("list-jobs"));
    assert.ok(assess.calls.includes("create-issue"));
    assert.deepEqual(assess.notices, []);
    assert.equal(assess.outputs.decision, "fix-forward");

    const close = makeRuntime(repository, event, "success");
    await ops.closeClearedRedMainIssues(close.runtime);
    assert.ok(close.calls.includes("close-issue"));
    assert.deepEqual(close.notices, []);
    assert.equal(close.outputs["closed-count"], "1");
  });
}

test("recovery fails before any GitHub call when automation.json is invalid", async () => {
  const ops = await loadOps();
  const repository = makeRepository({
    schemaVersion: 1,
    capabilities: { [CAPABILITY]: { enabled: "false" } },
  });
  const { runtime, calls } = makeRuntime(repository, "schedule", "failure");
  await assert.rejects(ops.assessRedMainRecovery(runtime), {
    name: "ConfigValidationError",
  });
  await assert.rejects(ops.closeClearedRedMainIssues(runtime), {
    name: "ConfigValidationError",
  });
  assert.deepEqual(calls, []);
});

test("recover-red-main.yml reads the capability from the default branch checkout", () => {
  const workflow = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/recover-red-main.yml"),
      "utf8",
    ),
  );
  const { steps } = workflow.jobs["assess-red-main"];
  const checkouts = steps.filter((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.equal(checkouts.length, 1);
  assert.equal(steps[0], checkouts[0]);
  assert.match(
    checkouts[0].with.ref,
    /^\$\{\{ github\.event\.repository\.default_branch \}\}$/u,
  );
  assert.equal(checkouts[0].with.repository, undefined);
  assert.equal(checkouts[0].with.path, undefined);
  for (const id of ["assess", "close-cleared"]) {
    assert.match(
      steps.find((step) => step.id === id).env.AUTOMATION_CONFIG_PATH,
      /^\$\{\{ steps\.opts\.outputs\.config-path \}\}$/u,
    );
  }
});
