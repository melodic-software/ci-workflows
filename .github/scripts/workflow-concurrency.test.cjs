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
  assert.equal(stageDoc.jobs["resolve-options"], undefined);
  assert.match(
    String(stageDoc.jobs["run-primary"]?.with?.["options-json"] ?? ""),
    /"ctx":\{0\}[\s\S]*?inputs\.options-json \|\| '\{\}'/u,
  );
  assert.match(
    String(stageDoc.jobs["run-fallback"]?.with?.["options-json"] ?? ""),
    /"ctx":\{0\}[\s\S]*?inputs\.options-json \|\| '\{\}'/u,
  );

  const readScript = (n) =>
    fs.readFileSync(path.join(REPO_ROOT, ".github/scripts", n), "utf8");
  const workQueueWfText = readWorkflow("implement-work-item.yml").text;
  const workQueueOps = readScript("automation-work-queue.mjs");
  assert.doesNotMatch(workQueueWfText, /labels:\s*'agent-ready'/u);
  assert.doesNotMatch(workQueueOps, /labels:\s*['"]agent-ready['"]/u);
  assert.doesNotMatch(workQueueWfText, /l\.toLowerCase\(\) === 'agent-ready'/u);
  assert.match(workQueueOps, /github\.graphql\(/u);
  assert.match(workQueueOps, /issueFieldValues\(first:\s*20\)/u);
  assert.match(workQueueOps, /work status/iu);
  const simplifyWfText = readWorkflow("simplify-code.yml").text;
  const simplifyRunOps = readScript("automation-simplify-run.mjs");
  assert.doesNotMatch(simplifyWfText, /labels:\s*'agent-ready'/u);
  assert.doesNotMatch(simplifyRunOps, /labels:\s*['"]agent-ready['"]/u);
  assert.doesNotMatch(simplifyWfText, /needs-triage/u);
  assert.doesNotMatch(simplifyRunOps, /needs-triage/u);
  const triageOps = readScript("automation-work-triage-ops.mjs");
  assert.match(triageOps, /issueFieldValues\(first:\s*20\)/u);
  const workMarkers = readScript("automation-work-markers.mjs");
  assert.match(workMarkers, /readIssueField\(item,\s*"priority"\)/u);
});

test("_partitioned-agent-stage non-minting orchestration jobs run on inputs.control-runner without id-token: write", () => {
  const stageDoc = readWorkflow("_partitioned-agent-stage.yml").doc;
  assert.equal(stageDoc.jobs["resolve-options"], undefined);
  for (const jobId of ["select-fallback-partitions"]) {
    const job = stageDoc.jobs[jobId];
    assert.ok(job, `_partitioned-agent-stage.yml missing job ${jobId}`);
    assert.equal(
      job["runs-on"],
      `\${{ inputs.control-runner }}`,
      `${jobId} is a lightweight planning job and must run on inputs.control-runner`,
    );
    assert.equal(
      job.permissions?.["id-token"],
      undefined,
      `${jobId} must not request id-token permission`,
    );
  }
});
