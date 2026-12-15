"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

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

test("automation.json configures a runnable affectedTestCommand and validates cleanly", async () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, "automation.json"), "utf8");
  const automationConfig = JSON.parse(raw);
  const cmd = automationConfig?.checks?.affectedTestCommand;
  assert.equal(typeof cmd, "string");
  assert.ok(cmd.trim().length > 0);
  const { parseAutomationConfig } = await import(
    pathToFileURL(
      path.join(
        REPO_ROOT,
        "packages/automation-core/src/shared/configuration/index.ts",
      ),
    ).href
  );
  const loaded = parseAutomationConfig({
    sourcePath: "automation.json",
    jsonText: raw,
    strict: true,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.config?.checks.affectedTestCommand, cmd);
  const testPaths = cmd.match(/\.github\/scripts\/[^\s]+\.test\.cjs/gu) ?? [];
  assert.ok(testPaths.length > 0);
  for (const rel of testPaths) {
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, rel)),
      `affectedTestCommand script missing on disk: ${rel}`,
    );
  }
  assert.equal(
    automationConfig?.stages?.["work-implementation"]?.enabled,
    true,
  );
});

test("on-work-implement.yml calls verify-trigger and implement-work-item reusables at @main with job-level concurrency", () => {
  const workflow = readYaml(".github/workflows/on-work-implement.yml");
  assert.equal(workflow.name, "On Work Implement");
  assert.deepEqual(workflow.permissions, {});
  assert.equal(workflow.concurrency, undefined);
  assert.deepEqual(Object.keys(workflow.jobs ?? {}), [
    "verify-trigger",
    "implement-work-item",
  ]);
  const gate = workflow.jobs["verify-trigger"];
  assert.equal(
    gate.uses,
    "melodic-software/ci-workflows/.github/workflows/verify-trigger.yml@main",
  );
  assert.equal(gate["cache-mode"], "none");
  assert.equal(gate.with?.runner, "ubuntu-24.04");
  assert.equal(gate.with?.["config-path"], "automation.json");
  assert.equal(
    gate.with?.["trusted-workflow-run-path"],
    ".github/workflows/pr-require-checks.yml",
  );
  assert.equal(gate.with?.["trusted-workflow-run-job"], "CI Status");
  assert.deepEqual(workflow.on?.workflow_run?.workflows, ["PR Require Checks"]);
  assert.match(String(gate.if ?? ""), /issue_field\.name == 'Work status'/u);
  const work = workflow.jobs["implement-work-item"];
  assert.equal(
    work.uses,
    "melodic-software/ci-workflows/.github/workflows/implement-work-item.yml@main",
  );
  assert.equal(work["cache-mode"], "none");
  assert.equal(work.concurrency?.["cancel-in-progress"], false);
  assert.equal(work.with?.["agent-runner"], "ubuntu-24.04");
  assert.equal(work.with?.["control-runner"], "ubuntu-24.04");
  assert.equal(work.with?.["config-path"], "automation.json");
  assert.deepEqual(work.permissions, {
    contents: "read",
    "id-token": "write",
  });
});
