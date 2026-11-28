"use strict";

// Offline stale-lockfile contract for `.github/workflows/actions.lock`.
// Verifies that every workflow under `.github/workflows/` is onboarded, every
// direct external action ref (including refs nested inside `parallel:` blocks
// and `$/.github/actions/*` composites) is locked with matching SHA, no stale
// workflow or orphaned dependency entry remains, no `uses: ./` local ref
// bypasses the lockfile, and actions/cache stays on v6.
//
// Maintenance: because every workflow is onboarded here, Dependabot
// regenerates matching lockfile entries in the same PR on version bumps
// without extra configuration; only newly added workflows need `gh actions-lock`
// (https://docs.github.com/en/actions/how-tos/administer/enforce-workflow-lockfiles#2-keep-lockfiles-current).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  flattenSteps,
  listWorkflowFiles,
  normalizeActionKey,
  verifyActionsLock,
} = require("./verify-actions-lock.cjs");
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
  return files.sort();
}

test("actions.lock exists, parses cleanly, and covers every workflow without stale entries", () => {
  const result = verifyActionsLock({
    repoRoot: REPO_ROOT,
    requireAllWorkflows: true,
    allowLocalActions: false,
    requireLockfile: true,
  });

  assert.equal(
    result.status,
    "ok",
    `actions.lock verification failed:\n${result.findings
      .map((finding) => `- ${finding.file}: ${finding.message}`)
      .join("\n")}`,
  );
  assert.deepEqual(result.findings, []);
  assert.ok(result.checkedWorkflows > 0, "expected at least one workflow");

  for (const [depKey, record] of Object.entries(result.lockfile.dependencies)) {
    const { repo } = normalizeActionKey(depKey);
    if (repo === "actions/cache") {
      assert.match(
        String(record.ref ?? ""),
        /^v6\./u,
        `actions/cache must stay on v6 (got ${record.ref})`,
      );
    }
  }
});

test("every self-repo workflow and composite action reference uses $/ instead of ./", () => {
  const offenders = [];

  for (const workflowPath of listWorkflowFiles(REPO_ROOT)) {
    const workflow = parseWorkflow(
      fs.readFileSync(path.join(REPO_ROOT, workflowPath), "utf8"),
    );
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job || typeof job !== "object") continue;
      if (typeof job.uses === "string" && job.uses.trim().startsWith("./")) {
        offenders.push(`${workflowPath} job ${jobId}: ${job.uses.trim()}`);
      }
      for (const step of flattenSteps(job.steps)) {
        if (
          typeof step.uses === "string" &&
          step.uses.trim().startsWith("./")
        ) {
          offenders.push(`${workflowPath} job ${jobId}: ${step.uses.trim()}`);
        }
      }
    }
  }

  for (const actionPath of listActionFiles()) {
    const composite = parseWorkflow(
      fs.readFileSync(path.join(REPO_ROOT, actionPath), "utf8"),
    );
    for (const step of flattenSteps(composite?.runs?.steps)) {
      if (typeof step.uses === "string" && step.uses.trim().startsWith("./")) {
        offenders.push(`${actionPath}: ${step.uses.trim()}`);
      }
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `self-repo refs must use '$/...' instead of './...':\n${offenders.join("\n")}`,
  );
});
