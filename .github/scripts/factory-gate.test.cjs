"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { verifyActionsLock } = require("./verify-actions-lock.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readYaml(relPath) {
  return parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8"));
}

function reusableWorkflowRef(usesValue) {
  const match =
    /^(?:\$\/|[^/]+\/[^/]+\/)\.github\/workflows\/([^@]+\.ya?ml)(?:@.*)?$/u.exec(
      String(usesValue ?? "").trim(),
    );
  return match ? match[1] : null;
}

function maxWorkflowNestingDepth(workflowName, trail = new Set()) {
  if (trail.has(workflowName)) {
    throw new Error(`cycle detected: ${[...trail, workflowName].join(" -> ")}`);
  }
  const nextTrail = new Set(trail);
  nextTrail.add(workflowName);
  const doc = readYaml(path.join(".github", "workflows", workflowName));
  let maxChild = 0;
  for (const job of Object.values(doc.jobs ?? {})) {
    const child = reusableWorkflowRef(job?.uses);
    if (child) {
      maxChild = Math.max(maxChild, maxWorkflowNestingDepth(child, nextTrail));
    }
  }
  return 1 + maxChild;
}

test("_factory-gate.yml enforces workflow_call, required runner input, least-privilege permissions, and internal $/ action refs", () => {
  const workflow = readYaml(".github/workflows/_factory-gate.yml");
  assert.equal(workflow.name, "Factory Gate");
  assert.deepEqual(Object.keys(workflow.on ?? {}), ["workflow_call"]);
  assert.deepEqual(workflow.permissions, {});

  const inputs = workflow.on.workflow_call.inputs;
  assert.deepEqual(inputs.runner, {
    description: inputs.runner.description,
    type: "string",
    required: true,
  });
  for (const optionalInput of [
    "app-label",
    "app-field-name",
    "app-field-option-name",
    "bot-sender-ids",
    "trusted-workflow-run-path",
    "trusted-workflow-run-job",
  ]) {
    assert.equal(inputs[optionalInput]?.type, "string");
    assert.equal(inputs[optionalInput]?.required, false);
    assert.equal(inputs[optionalInput]?.default, "");
  }

  assert.deepEqual(Object.keys(workflow.jobs ?? {}), ["verify-trigger"]);
  const job = workflow.jobs["verify-trigger"];
  assert.equal(job["runs-on"], `\${{ inputs.runner }}`);
  assert.equal(job["cache-mode"], "none");
  assert.deepEqual(job.permissions, {
    actions: "read",
    contents: "read",
    issues: "read",
  });
  assert.equal(job.env?.API_BUDGET_TOKEN, "github-token");
  assert.equal(
    workflow.on.workflow_call.outputs.proceed?.value,
    `\${{ jobs.verify-trigger.outputs.proceed }}`,
  );
  assert.equal(
    workflow.on.workflow_call.outputs.reason?.value,
    `\${{ jobs.verify-trigger.outputs.reason }}`,
  );

  const steps = job.steps ?? [];
  const usesList = steps.map((s) => s.uses);
  assert.deepEqual(usesList, [
    "$/.github/actions/setup-pinned-node",
    "$/.github/actions/download-standards",
    "$/.github/actions/check-trusted-trigger",
    "$/.github/actions/report-api-budget",
  ]);
  const setupStep = steps[0];
  assert.match(String(setupStep.if), /runner\.environment == 'self-hosted'/u);
  assert.equal(setupStep.with?.["allow-preinstalled"], "true");

  const gateStep = steps[2];
  assert.equal(gateStep.id, "gate");
  assert.equal(
    gateStep.with?.["standards-path"],
    `\${{ steps.standards.outputs.path }}`,
  );
  assert.equal(gateStep.with?.["require-pr"], "false");
  assert.equal(gateStep.with?.["require-kind"], "human");
  assert.equal(
    gateStep.with?.["lanes-app-id"],
    `\${{ vars.AUTOMATION_LANES_APP_SENDER_ID }}`,
  );
  assert.equal(
    gateStep.with?.["app-field-name"],
    `\${{ inputs.app-field-name }}`,
  );
  assert.equal(
    gateStep.with?.["app-field-option-name"],
    `\${{ inputs.app-field-option-name }}`,
  );
  assert.equal(
    gateStep.with?.["trusted-workflow-run-path"],
    `\${{ inputs.trusted-workflow-run-path }}`,
  );
  assert.equal(
    gateStep.with?.["trusted-workflow-run-job"],
    `\${{ inputs.trusted-workflow-run-job }}`,
  );

  const budgetStep = steps[3];
  assert.equal(budgetStep.if, `\${{ always() }}`);
  assert.equal(budgetStep["continue-on-error"], true);
  assert.deepEqual(budgetStep.with, { tokens: "github-token" });
});

test("thin caller + _factory-gate.yml and factory-work.yml stay within GitHub Actions 4-level nesting cap", () => {
  const gateDepthFromThinCaller =
    1 + maxWorkflowNestingDepth("_factory-gate.yml");
  const workDepthFromThinCaller =
    1 + maxWorkflowNestingDepth("factory-work.yml");
  assert.equal(gateDepthFromThinCaller, 2);
  assert.ok(
    gateDepthFromThinCaller <= 4,
    `_factory-gate.yml nesting exceeded 4: ${gateDepthFromThinCaller}`,
  );
  assert.ok(
    workDepthFromThinCaller <= 4,
    `factory-work.yml nesting exceeded 4: ${workDepthFromThinCaller}`,
  );
});

test("actions.lock covers _factory-gate.yml cleanly", () => {
  const result = verifyActionsLock({
    repoRoot: REPO_ROOT,
    requireAllWorkflows: true,
    allowLocalActions: false,
    requireLockfile: true,
  });
  assert.equal(result.status, "ok");
  assert.deepEqual(
    result.lockfile.workflows[".github/workflows/_factory-gate.yml"],
    [],
  );
});

test("check-trusted-trigger action metadata documents all inputs and ensures pinned node before node execution", () => {
  const action = readYaml(".github/actions/check-trusted-trigger/action.yml");
  assert.equal(action.name, "Check Trusted Trigger");
  assert.equal(action.runs?.using, "composite");
  for (const [name, spec] of Object.entries(action.inputs ?? {})) {
    assert.ok(
      typeof spec?.description === "string" && spec.description.trim() !== "",
      `input ${name} requires a description`,
    );
  }
  const steps = action.runs?.steps ?? [];
  assert.equal(steps.length, 2);
  assert.equal(steps[0].shell, "bash");
  assert.match(String(steps[0].run), /setup-pinned-node\/ensure-node\.sh/u);
  assert.equal(steps[1].id, "check");
  assert.equal(steps[1].shell, "bash");
  assert.match(String(steps[1].run), /check-trusted-trigger\.mjs/u);
});

test(".factory.json configures a runnable affectedTestCommand for Factory Work", () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, ".factory.json"), "utf8");
  const factoryConfig = JSON.parse(raw);
  const cmd = factoryConfig?.checks?.affectedTestCommand;
  assert.equal(typeof cmd, "string");
  assert.ok(cmd.trim().length > 0);
  const out = execFileSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `import { loadConfig } from "./packages/factory-core/src/slices/config/index.mjs";
     const parsed = loadConfig(new Map([[".factory.json", process.argv[1]]]));
     if (!parsed.checks.affectedTestCommand) process.exit(1);`,
      raw,
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const testPaths = cmd.match(/\.github\/scripts\/[^\s]+\.test\.cjs/gu) ?? [];
  assert.ok(testPaths.length > 0);
  for (const rel of testPaths) {
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, rel)),
      `affectedTestCommand script missing on disk: ${rel}`,
    );
  }
  assert.equal(factoryConfig?.stages?.work?.enabled, true);
  assert.equal(out, "");
});

test("factory-work-hosted.yml calls local $/ _factory-gate and factory-work reusables with cache-mode none and OAuth-only secrets", () => {
  const workflow = readYaml(".github/workflows/factory-work-hosted.yml");
  assert.equal(workflow.name, "Factory Work Hosted");
  assert.deepEqual(Object.keys(workflow.on ?? {}).sort(), [
    "issues",
    "workflow_dispatch",
    "workflow_run",
  ]);
  assert.deepEqual(workflow.on.issues?.types, ["field_added"]);
  assert.deepEqual(workflow.on.workflow_run?.workflows, ["PR Require Checks"]);
  assert.deepEqual(workflow.on.workflow_run?.branches, ["main"]);
  assert.deepEqual(workflow.permissions, {});
  assert.equal(workflow.concurrency?.["cancel-in-progress"], false);
  assert.match(
    String(workflow.concurrency?.group),
    /issue_field\.name != 'Work status'/u,
  );
  assert.deepEqual(Object.keys(workflow.jobs ?? {}), [
    "verify-trigger",
    "factory-work",
  ]);
  const gate = workflow.jobs["verify-trigger"];
  assert.equal(gate.uses, "$/.github/workflows/_factory-gate.yml");
  assert.equal(gate["cache-mode"], "none");
  assert.equal(gate.with?.runner, "ubuntu-24.04");
  const upstreamPath = gate.with?.["trusted-workflow-run-path"];
  assert.equal(upstreamPath, ".github/workflows/pr-require-checks.yml");
  assert.equal(gate.with?.["trusted-workflow-run-job"], "CI Status");
  const upstreamWorkflow = readYaml(upstreamPath);
  assert.equal(upstreamWorkflow.name, workflow.on.workflow_run.workflows[0]);
  assert.ok(
    Array.isArray(upstreamWorkflow.on?.push?.branches) &&
      upstreamWorkflow.on.push.branches.includes("main"),
  );
  const work = workflow.jobs["factory-work"];
  assert.equal(work.uses, "$/.github/workflows/factory-work.yml");
  assert.equal(work["cache-mode"], "none");
  assert.equal(work.with?.runner, "ubuntu-24.04");
  assert.match(
    String(work.if),
    /needs\.verify-trigger\.outputs\.proceed == 'true'/u,
  );
  assert.deepEqual(Object.keys(work.secrets ?? {}).sort(), [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  ]);
});
