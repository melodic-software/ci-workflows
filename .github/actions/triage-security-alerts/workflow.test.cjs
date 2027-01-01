"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const { flattenSteps } = require("#scripts/workflow-steps.cjs");
const { parseWorkflow } = require("#scripts/workflow-yaml");
const { evaluate } = require("#scripts/actions-expression.cjs");
const workflow = parseWorkflow(
  readFileSync(join(__dirname, "../../workflows/on-security-triage.yml"), "utf8"),
);
const job = workflow.jobs["triage-security-alerts"];
const step = (id) => job.steps.find((item) => item.id === id);
test("one serialized default-branch maintenance job uses only pinned actions and no workflow token", () => {
  assert.deepEqual(Object.keys(workflow.on), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(workflow.on.schedule, [{ cron: "23 10 * * *" }]);
  const { inputs } = workflow.on.workflow_dispatch;
  assert.deepEqual(Object.keys(inputs), ["repo", "dry_run", "sources"]);
  assert.equal(inputs.dry_run.default, true);
  assert.equal(inputs.dry_run.type, "boolean");
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(job.permissions, {});
  assert.equal(Object.keys(workflow.jobs).length, 1);
  assert.deepEqual(workflow.concurrency, {
    group: `\${{ github.workflow }}`,
    "cancel-in-progress": false,
  });
  assert.equal(job.environment.name, "security-triage");
  assert.match(job.if, /github\.event\.repository\.default_branch/u);
  for (const { uses } of flattenSteps(job.steps).filter((step) => step.uses))
    assert.match(
      uses,
      /^(?:\$\/\.github\/actions\/[a-z-]+|actions\/create-github-app-token@[a-f0-9]{40})$/u,
    );
});
test("missing credentials and dry plans never authorize a writer", () => {
  const permissions = (id) =>
    Object.fromEntries(
      Object.entries(step(id).with).filter(([key]) => key.startsWith("permission-")),
    );
  assert.deepEqual(permissions("reader"), {
    "permission-security-events": "read",
    "permission-issues": "read",
    "permission-actions": "read",
    "permission-vulnerability-alerts": "read",
    "permission-secret-scanning-alerts": "read",
  });
  assert.deepEqual(permissions("writer"), { "permission-issues": "write" });
  assert.match(
    job.env.TRIAGE_CONFIGURED,
    /SECURITY_TRIAGE_APP_CLIENT_ID.*SECURITY_TRIAGE_APP_PRIVATE_KEY/u,
  );
  for (const enabled of [true, false]) {
    const env = { TRIAGE_CONFIGURED: String(enabled) };
    assert.equal(evaluate(step("config").if, { env }), !enabled);
    assert.equal(evaluate(step("reader").if, { env }), enabled);
  }
  assert.equal(step("writer").with.repositories, `\${{ steps.plan.outputs.repositories }}`);
  const enabled = (dry_run, repositories) =>
    evaluate(step("writer").if, {
      inputs: { dry_run },
      steps: { plan: { outputs: { repositories } } },
    });
  assert.equal(enabled(true, "demo"), false);
  assert.equal(enabled(false, ""), false);
  assert.equal(enabled(false, "demo"), true);
});

test("dispatch masks full and bare names before any token or action input, even on dry runs", () => {
  const mask = step("mask");
  assert.equal(job.steps[0], mask);
  assert.ok(job.steps.indexOf(mask) < job.steps.indexOf(step("reader")));
  assert.equal(mask.if, undefined);
  assert.doesNotMatch(JSON.stringify(job), /\$\{\{[^}]*inputs\.repo/u);
  assert.equal(step("reader").with.repositories, `\${{ steps.mask.outputs.repo }}`);
  assert.equal(step("plan").with.repo, step("reader").with.repositories);
  const dir = makeTemporaryDirectory("mask-repo-");
  const event = join(dir, "event");
  const output = join(dir, "output");
  const execute = (repo) => {
    writeFileSync(
      event,
      JSON.stringify(repo === undefined ? {} : { inputs: { repo, dry_run: true } }),
    );
    writeFileSync(output, "");
    return spawnSync("bash", ["-eo", "pipefail", "-c", mask.run], {
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY_OWNER: "company",
      },
      encoding: "utf8",
    });
  };
  for (const repo of ["project--one", "company/project--one", "", undefined]) {
    const result = execute(repo);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      repo ? "::add-mask::company/project--one\n::add-mask::project--one\n" : "",
    );
    assert.equal(readFileSync(output, "utf8").trim(), repo ? "repo=project--one" : "repo=");
  }
  for (const repo of [
    "foreign/project",
    "one,two",
    "company/",
    "project\n::warning::unsafe",
    "project%0Aunsafe",
  ]) {
    const result = execute(repo);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout + readFileSync(output, "utf8"), "");
    assert.doesNotMatch(result.stderr, /project|unsafe/u);
  }
});
