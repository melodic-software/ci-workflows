"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { compareCodeUnits } = require("#automation-core/types");

const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");

function listActionFiles(directory = ACTIONS_DIR) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listActionFiles(full));
    } else if (entry.isFile() && entry.name === "action.yml") {
      files.push(path.relative(REPO_ROOT, full));
    }
  }
  return files.sort(compareCodeUnits);
}

test("actions/cache stays on v6", () => {
  const lock = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/actions.lock"), "utf8"),
  );
  const cache = Object.entries(lock.dependencies).filter(([key]) =>
    key.startsWith("actions/cache@"),
  );
  assert.ok(cache.length > 0);
  for (const [key, { ref }] of cache) {
    assert.match(String(ref), /^v6\./u, key);
  }
});

test("every self-repo workflow and composite action reference uses $/ instead of ./", () => {
  const offenders = [];
  const check = (where, uses) => {
    if (typeof uses === "string" && uses.trim().startsWith("./")) {
      offenders.push(`${where}: ${uses.trim()}`);
    }
  };

  for (const workflowPath of fs.globSync(".github/workflows/*.yml", { cwd: REPO_ROOT })) {
    const workflow = parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, workflowPath), "utf8"));
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job || typeof job !== "object") continue;
      check(`${workflowPath} job ${jobId}`, job.uses);
      for (const step of flattenSteps(job.steps)) {
        check(`${workflowPath} job ${jobId}`, step.uses);
      }
    }
  }

  for (const actionPath of listActionFiles()) {
    const composite = parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, actionPath), "utf8"));
    for (const step of flattenSteps(composite?.runs?.steps)) {
      check(actionPath, step.uses);
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `self-repo refs must use '$/...' instead of './...':\n${offenders.join("\n")}`,
  );
});
