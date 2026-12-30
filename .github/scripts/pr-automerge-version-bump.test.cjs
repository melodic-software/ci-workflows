"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const GITHUB_DIR = path.join(__dirname, "..");
const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(GITHUB_DIR, file), "utf8"));
const arming = readYaml("workflows/pr-automerge-version-bump.yml");
const job = arming.jobs["enable-auto-merge"];
const armStep = job.steps.find(({ with: inputs }) => inputs?.command === "arm");
const tokenStep = job.steps.find(({ id }) => id === "app-token");
const review = readYaml("workflows/on-pull-request-review.yml");
const caller = review.jobs["pr-automerge-version-bump"];
const RELEASE_BOT = "melodic-release[bot]";
const TOKEN_ACTION = "actions/request-version-bump-token";

const JOB_TOKEN = /\bgithub\.token\b|\bsecrets\.GITHUB_TOKEN\b/u;
const MERGES = /enqueuePullRequest|enablePullRequestAutoMerge|"pr", "merge"/u;
const SHARES_MERGE_CODE = /\.\.\/automerge-dependabot\//u;
const LOCAL_ACTION = /^\$\/\.github\/actions\/(.+)$/u;
const NO_CALLER_LEFT = new Set(["pr-automerge-dependabot.yml"]);

function canMerge(action) {
  const directory = path.join(GITHUB_DIR, "actions", action);
  const files = fs
    .readdirSync(directory)
    .filter((name) => /\.(?:[cm]?js|py|sh|yml)$/u.test(name) && !/test/u.test(name));
  return files.some((name) => {
    const source = fs.readFileSync(path.join(directory, name), "utf8");
    return MERGES.test(source) || SHARES_MERGE_CODE.test(source);
  });
}

function tokensOf(step, action) {
  const declared = readYaml(`actions/${action}/action.yml`).inputs ?? {};
  const names = Object.keys(declared).filter((name) => /token$/u.test(name));
  if (names.length === 0) return ["github.token"];
  return names.map((name) => String(step.with?.[name] ?? declared[name].default ?? ""));
}

function findJobTokenMerges(file) {
  const workflow = readYaml(`workflows/${file}`);
  return Object.entries(workflow.jobs ?? {}).flatMap(([id, { permissions, steps }]) => {
    if ((permissions ?? workflow.permissions)?.contents !== "write") return [];
    return flattenSteps(steps)
      .filter((step) => {
        const action = LOCAL_ACTION.exec(step.uses ?? "")?.[1];
        return action && canMerge(action) && tokensOf(step, action).some((t) => JOB_TOKEN.test(t));
      })
      .map(({ name }) => `${file}: ${id} / ${name}`);
  });
}

test("no job queues or arms with github.token, because GitHub then starts no merge_group run", () => {
  const files = fs
    .readdirSync(path.join(GITHUB_DIR, "workflows"))
    .filter((name) => name.endsWith(".yml"));
  const found = files.flatMap(findJobTokenMerges);
  assert.deepEqual(
    found.filter((entry) => !NO_CALLER_LEFT.has(entry.split(":")[0])),
    [],
  );
  for (const file of NO_CALLER_LEFT) {
    assert.ok(
      found.some((entry) => entry.startsWith(file)),
      `${file} is clean, so take it out of NO_CALLER_LEFT`,
    );
  }
});

test("the arming step gets the App token only, and the job token may do nothing", () => {
  assert.equal(tokenStep.uses, `$/.github/${TOKEN_ACTION}`);
  assert.equal(armStep.with.token, "$" + "{{ steps.app-token.outputs.token }}");
  assert.ok(job.steps.indexOf(tokenStep) < job.steps.indexOf(armStep));
  assert.deepEqual(job.permissions, {});
  assert.deepEqual(job.environment, {
    name: "$" + "{{ inputs.environment }}",
    deployment: false,
  });
});

test("the arming job takes the App keys by the names that the bump workflow takes", () => {
  const bump = readYaml("workflows/bump-pinned-versions.yml");
  assert.deepEqual(
    Object.keys(arming.on.workflow_call.secrets),
    Object.keys(bump.on.workflow_call.secrets),
  );
  const { "permission-workflows": ownWorkflows, ...own } = tokenStep.with;
  const { "permission-workflows": bumpWorkflows, ...other } = bump.jobs.bump.steps.find(
    ({ id }) => id === "app-token",
  ).with;
  assert.deepEqual(own, other);
  assert.ok(ownWorkflows && bumpWorkflows);
  assert.equal(evaluate(ownWorkflows, { inputs: { "permission-workflows": true } }), "write");
  assert.equal(evaluate(ownWorkflows, { inputs: { "permission-workflows": false } }), "");
});

test("a missing App key stops the job with a text that names the fix", () => {
  const run = (env) =>
    spawnSync("bash", [path.join(GITHUB_DIR, TOKEN_ACTION, "check-key.sh")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HAS_CLIENT_ID: "true", HAS_PRIVATE_KEY: "true", ...env },
    });
  assert.equal(run({}).status, 0);
  for (const [missing, name] of [
    ["HAS_PRIVATE_KEY", /no private key/u],
    ["HAS_CLIENT_ID", /no client ID/u],
  ]) {
    const { status, stdout } = run({ [missing]: "false" });
    assert.equal(status, 1);
    assert.match(stdout, /^::error::/u);
    assert.match(stdout, name);
    assert.match(stdout, /Fix: .*Not a fix: .*github\.token/u);
  }
});

const PASSED = {
  "resolve-review-trigger": {
    outputs: { "pr-author": RELEASE_BOT, "head-ref": "version-bump/biome", "pr-number": "7" },
  },
  "review-pull-request": { outputs: { "pipeline-outcome": "pass" } },
};
const arms = (event, needs = PASSED) =>
  evaluate(caller.if, { github: { event_name: event }, needs });

test("the caller arms only in a run on the default branch, the one ref that the environment accepts", () => {
  assert.equal(arms("workflow_run"), true);
  assert.equal(arms("workflow_dispatch"), true);
  assert.equal(arms("pull_request"), false);
  const change = (id, outputs) => ({
    ...PASSED,
    [id]: { outputs: { ...PASSED[id].outputs, ...outputs } },
  });
  for (const needs of [
    change("review-pull-request", { "pipeline-outcome": "hold" }),
    change("resolve-review-trigger", { "pr-author": "octocat" }),
    change("resolve-review-trigger", { "head-ref": "feat/x" }),
  ]) {
    assert.equal(arms("workflow_run", needs), false);
  }
  assert.equal(caller.with.environment, "plugin-release");
  assert.equal(caller.with["permission-workflows"], true);
  assert.deepEqual(caller.secrets, {
    PLUGIN_RELEASE_APP_PRIVATE_KEY: "$" + "{{ secrets.PLUGIN_RELEASE_APP_PRIVATE_KEY }}",
  });
  assert.equal(caller.permissions && Object.keys(caller.permissions).length, 0);
});
