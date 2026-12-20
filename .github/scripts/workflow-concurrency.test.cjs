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

  const unblockDoc = readWorkflow("unblock-pull-request.yml").doc;
  assert.match(
    String(unblockDoc.jobs["unblock-pr"]?.with?.["options-json"] ?? ""),
    /"ctx":\{0\}[\s\S]*?toJSON\(needs\.resolve-unblock\.outputs\)/u,
  );
  assert.equal(
    unblockDoc.jobs["resolve-unblock"]?.outputs?.["config-path"],
    `\${{ steps.opts.outputs.config-path }}`,
  );
  const stageDoc = readWorkflow("_partitioned-agent-stage.yml").doc;
  assert.match(
    String(stageDoc.jobs["run-primary"]?.with?.["options-json"] ?? ""),
    /"ctx":\{0\}[\s\S]*?needs\.resolve-options\.outputs\.resolved-json/u,
  );
  assert.match(
    String(stageDoc.jobs["run-fallback"]?.with?.["options-json"] ?? ""),
    /"ctx":\{0\}[\s\S]*?needs\.resolve-options\.outputs\.resolved-json/u,
  );
  assert.equal(
    stageDoc.jobs["resolve-options"]?.outputs?.["resolved-json"],
    `\${{ steps.opts.outputs.resolved-json }}`,
  );

  const readScript = (n) =>
    fs.readFileSync(path.join(REPO_ROOT, ".github/scripts", n), "utf8");
  for (const [wf, file] of [
    ["implement-work-item.yml", "automation-work-queue.mjs"],
    ["simplify-code.yml", "automation-simplify-ops.mjs"],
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
  const triageOps = readScript("automation-work-triage-ops.mjs");
  assert.match(triageOps, /issueFieldValues\(first:\s*20\)/u);
  assert.doesNotMatch(readWorkflow("simplify-code.yml").text, /needs-triage/u);
  assert.doesNotMatch(
    readScript("automation-simplify-ops.mjs"),
    /needs-triage/u,
  );
  const workMarkers = readScript("automation-work-markers.mjs");
  assert.match(workMarkers, /readIssueField\(item,\s*"priority"\)/u);
});

test("_partitioned-agent-stage non-minting orchestration jobs run on inputs.agent-runner without id-token: write", () => {
  const stageDoc = readWorkflow("_partitioned-agent-stage.yml").doc;
  for (const jobId of ["resolve-options", "select-fallback-partitions"]) {
    const job = stageDoc.jobs[jobId];
    assert.ok(job, `_partitioned-agent-stage.yml missing job ${jobId}`);
    assert.equal(
      job["runs-on"],
      `\${{ inputs.agent-runner }}`,
      `${jobId} does not mint OIDC tokens and must run on inputs.agent-runner`,
    );
    assert.equal(
      job.permissions?.["id-token"],
      undefined,
      `${jobId} must not request id-token permission`,
    );
  }
});
