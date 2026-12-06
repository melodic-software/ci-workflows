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

test("factory-pr-pipeline-unblock.yml, factory-work.yml, _three-leg-stage.yml, and _agent-leg.yml wire CI log fetch, thread resolution, reviewer registry, and declarative check tools", () => {
  const unblock = readWorkflow("factory-pr-pipeline-unblock.yml");
  const unblockDoc = unblock.doc;
  assert.equal(unblockDoc.jobs["resolve-unblock"].permissions?.actions, "read");
  assert.doesNotMatch(
    unblock.text,
    /chatgpt-codex-connector/u,
    "factory-pr-pipeline-unblock.yml must read trusted reviewer bots from config instead of hardcoding chatgpt-codex-connector",
  );
  assert.equal(
    unblockDoc.jobs["resolve-unblock"].outputs?.["check-tools"],
    `\${{ steps.config.outputs.check-tools }}`,
  );
  assert.equal(
    unblockDoc.jobs["unblock-pr"].with?.["tools-to-install"],
    `\${{ needs.resolve-unblock.outputs.check-tools }}`,
  );
  assert.equal(
    unblockDoc.on.workflow_call.outputs?.["resolved-thread-count"]?.value,
    `\${{ jobs.publish-unblock.outputs.resolved-thread-count }}`,
  );
  assert.ok(
    unblockDoc.jobs["publish-unblock"].steps.some(
      (s) => s.id === "resolve-threads",
    ),
  );

  const workDoc = readWorkflow("factory-work.yml").doc;
  assert.equal(
    workDoc.jobs["select-wip-slot"].outputs?.["check-tools"],
    `\${{ steps.config.outputs.check-tools }}`,
  );
  assert.equal(
    workDoc.jobs["resolve-issue"].with?.["tools-to-install"],
    `\${{ needs.select-wip-slot.outputs.check-tools }}`,
  );
  const threeLegStage = readWorkflow("_three-leg-stage.yml").doc;
  for (const leg of ["run-api-key", "run-subscription", "run-fallback"]) {
    assert.equal(
      threeLegStage.jobs[leg].with?.["tools-to-install"],
      `\${{ inputs.tools-to-install }}`,
    );
  }

  const legDoc = readWorkflow("_agent-leg.yml").doc;
  assert.equal(legDoc.on.workflow_call.inputs["tools-to-install"]?.default, "");
  assert.notEqual(
    legDoc.on.workflow_call.inputs["tools-to-install"]?.required,
    true,
  );
  const ensureToolsStep = legDoc.jobs["run-agent-leg"].steps.find(
    (s) =>
      s.uses === "$/.github/actions/run-factory-core" &&
      s.with?.command === "ensure-check-tools",
  );
  assert.ok(
    ensureToolsStep !== undefined,
    "_agent-leg.yml must invoke run-factory-core ensure-check-tools",
  );
});

test("reusable workflow call graph never exceeds GitHub Actions 4-level nesting limit (external caller + <=3 internal levels)", () => {
  const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
  const files = fs
    .readdirSync(workflowsDir)
    .filter((f) => /\.ya?ml$/u.test(f))
    .sort();
  const edges = new Map();
  for (const file of files) {
    const { doc } = readWorkflow(file);
    const callees = new Set();
    for (const job of Object.values(doc.jobs ?? {})) {
      if (typeof job?.uses !== "string") continue;
      const m = /^\$\/\.github\/workflows\/([^/]+\.ya?ml)$/u.exec(job.uses);
      if (m) callees.add(m[1]);
    }
    edges.set(file, [...callees]);
  }
  const maxDepth = (file, stack = []) => {
    assert.equal(
      stack.includes(file),
      false,
      `cycle in reusable workflow graph: ${[...stack, file].join(" -> ")}`,
    );
    const next = edges.get(file) ?? [];
    if (next.length === 0) return 1;
    return 1 + Math.max(...next.map((c) => maxDepth(c, [...stack, file])));
  };
  for (const file of files) {
    const { doc } = readWorkflow(file);
    const isReusable =
      doc.on === "workflow_call" ||
      (Array.isArray(doc.on) && doc.on.includes("workflow_call")) ||
      (doc.on && typeof doc.on === "object" && "workflow_call" in doc.on);
    const internalDepth = maxDepth(file);
    const totalDepth = isReusable ? internalDepth + 1 : internalDepth;
    assert.ok(
      totalDepth <= 4,
      `${file} reaches nesting depth ${totalDepth} (limit 4 including external caller)`,
    );
  }
});
