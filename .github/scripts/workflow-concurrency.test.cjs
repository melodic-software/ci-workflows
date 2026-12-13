"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

test("reusable workflow_call workflows never collide with caller concurrency groups using their filename prefix", () => {
  const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
  const files = fs
    .readdirSync(workflowsDir)
    .filter((f) => /\.ya?ml$/u.test(f))
    .sort();
  for (const file of files) {
    const { doc } = readWorkflow(file);
    if (!doc.on || typeof doc.on !== "object" || !("workflow_call" in doc.on)) {
      continue;
    }
    const group =
      typeof doc.concurrency === "string"
        ? doc.concurrency
        : typeof doc.concurrency?.group === "string"
          ? doc.concurrency.group
          : "";
    if (!group) continue;
    const stem = file.replace(/\.ya?ml$/u, "");
    assert.equal(
      group === stem || group.startsWith(`${stem}-`),
      false,
      `${file} top-level concurrency.group (${group}) must not use its own filename prefix "${stem}-" (deadlocks caller workflows using the same group)`,
    );
  }

  const unblockDoc = readWorkflow("factory-pr-pipeline-unblock.yml").doc;
  assert.equal(
    unblockDoc.concurrency?.group,
    `factory-unblock-exec-\${{ inputs.pr-number }}`,
  );
  assert.equal(
    unblockDoc.jobs["unblock-pr"]?.with?.["config-path"],
    `\${{ inputs.config-path }}`,
  );
  const threeLegDoc = readWorkflow("_three-leg-stage.yml").doc;
  assert.equal(
    threeLegDoc.jobs["run-subscription"]?.with?.["config-path"],
    `\${{ inputs.config-path }}`,
  );
  assert.equal(
    threeLegDoc.jobs["run-fallback"]?.with?.["config-path"],
    `\${{ inputs.config-path }}`,
  );

  const readScript = (n) =>
    fs.readFileSync(path.join(REPO_ROOT, ".github/scripts", n), "utf8");
  for (const [wf, file] of [
    ["factory-work.yml", "factory-work-ops.cjs"],
    ["factory-sweep.yml", "factory-sweep-ops.cjs"],
  ]) {
    const wfText = readWorkflow(wf).text;
    const ops = readScript(file);
    assert.doesNotMatch(wfText, /labels:\s*'agent-ready'/u);
    assert.doesNotMatch(ops, /labels:\s*['"]agent-ready['"]/u);
    assert.doesNotMatch(wfText, /l\.toLowerCase\(\) === 'agent-ready'/u);
    assert.match(ops, /github\.graphql\(/u);
    assert.match(ops, /issueFieldValues\(first:\s*20\)/u);
    assert.match(ops, /work status/iu);
  }
  const intakeOps = readScript("factory-intake-ops.cjs");
  assert.match(intakeOps, /issueFieldValues\(first:\s*20\)/u);
  assert.doesNotMatch(readWorkflow("factory-sweep.yml").text, /needs-triage/u);
  assert.doesNotMatch(readScript("factory-sweep-ops.cjs"), /needs-triage/u);
  const workOps = readScript("factory-work-ops.cjs");
  assert.match(workOps, /readIssueField\(item,\s*"priority"\)/u);
});
