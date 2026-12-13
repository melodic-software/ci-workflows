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

test("_agent-leg.yml overrides the run-claude-cli preamble that asks a credential-less leg to comment and label", () => {
  const cliStep = readWorkflow("_agent-leg.yml").doc.jobs[
    "run-agent-leg"
  ].steps.find((step) => step.id === "agent-claude");
  const preamble = String(cliStep?.with?.preamble ?? "");
  assert.match(preamble, /no GitHub credentials/u);
  assert.match(preamble, /do not try to comment, label, commit, or push/u);
  assert.doesNotMatch(preamble, /apply the repository's human-gated label/u);
});

test("_three-leg-stage.yml reports no failure class when a later leg succeeds after an earlier leg handed off", () => {
  const { doc } = readWorkflow("_three-leg-stage.yml");
  const outputs = doc.on.workflow_call.outputs;
  const evaluate = (expr, jobs) =>
    new Function(
      `return (${String(expr)
        .replace(/^\$\{\{\s*/u, "")
        .replace(/\s*\}\}$/u, "")
        .replace(/\bjobs\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, j, o) =>
          JSON.stringify(jobs[j]?.[o] ?? ""),
        )});`,
    )();

  const subscriptionHandoffThenFallbackSuccess = {
    "run-subscription": {
      outcome: "failure",
      "failure-class": "rate-limit",
      "lane-class": "rate-limit",
    },
    "run-fallback": {
      outcome: "success",
      "failure-class": "",
      "lane-class": "",
    },
  };
  assert.equal(
    evaluate(outputs.outcome.value, subscriptionHandoffThenFallbackSuccess),
    "success",
  );
  assert.equal(
    evaluate(
      outputs["failure-class"].value,
      subscriptionHandoffThenFallbackSuccess,
    ),
    "",
    "a successful fallback leg must not inherit the subscription leg's rate-limit class",
  );
  assert.equal(
    evaluate(
      outputs["lane-class"].value,
      subscriptionHandoffThenFallbackSuccess,
    ),
    "",
  );

  const fallbackFailed = {
    "run-subscription": {
      outcome: "failure",
      "failure-class": "rate-limit",
      "lane-class": "rate-limit",
    },
    "run-fallback": {
      outcome: "failure",
      "failure-class": "max-turns",
      "lane-class": "max-turns",
    },
  };
  assert.equal(
    evaluate(outputs["failure-class"].value, fallbackFailed),
    "max-turns",
  );
  assert.equal(
    evaluate(outputs["lane-class"].value, fallbackFailed),
    "max-turns",
  );

  assert.equal(evaluate(outputs["failure-class"].value, {}), "");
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

test("_three-leg-stage.yml, _sharded-three-leg-stage.yml, and _agent-leg.yml forward adapter/model/effort cleanly and preserve adapter + outcome outputs", () => {
  const legDoc = readWorkflow("_agent-leg.yml").doc;
  const threeLegDoc = readWorkflow("_three-leg-stage.yml").doc;
  const shardedDoc = readWorkflow("_sharded-three-leg-stage.yml").doc;

  for (const [name, doc] of [
    ["_agent-leg.yml", legDoc],
    ["_three-leg-stage.yml", threeLegDoc],
    ["_sharded-three-leg-stage.yml", shardedDoc],
  ]) {
    assert.notEqual(
      doc.on.workflow_call.inputs.model?.required,
      true,
      `${name} model input must allow empty string for vendor-default non-Claude adapters`,
    );
    assert.equal(doc.on.workflow_call.inputs.model?.default, "");
    assert.ok(
      doc.on.workflow_call.outputs?.adapter?.value,
      `${name} must expose adapter output`,
    );
    assert.ok(
      doc.on.workflow_call.outputs?.outcome?.value,
      `${name} must expose outcome output`,
    );
  }

  for (const [name, doc] of [
    ["_three-leg-stage.yml", threeLegDoc],
    ["_sharded-three-leg-stage.yml", shardedDoc],
  ]) {
    assert.equal(
      doc.jobs["run-api-key"].with?.adapter,
      `\${{ inputs.adapter }}`,
      `${name}:run-api-key must forward inputs.adapter`,
    );
    for (const leg of ["run-api-key", "run-subscription", "run-fallback"]) {
      assert.equal(
        doc.jobs[leg].with?.model,
        `\${{ inputs.model }}`,
        `${name}:${leg} must forward inputs.model`,
      );
      assert.equal(
        doc.jobs[leg].with?.effort,
        `\${{ inputs.effort }}`,
        `${name}:${leg} must forward inputs.effort`,
      );
    }
  }

  for (const key of [
    "api-key-outcome",
    "subscription-outcome",
    "fallback-outcome",
  ]) {
    assert.ok(
      threeLegDoc.on.workflow_call.outputs?.[key]?.value,
      `_three-leg-stage.yml must preserve ${key} output`,
    );
  }
  assert.ok(
    shardedDoc.on.workflow_call.outputs?.["leg-outcomes"]?.value,
    "_sharded-three-leg-stage.yml must preserve leg-outcomes output",
  );

  const subIf = String(threeLegDoc.jobs["run-subscription"].if ?? "");
  assert.match(
    subIf,
    /\(inputs\.adapter == '' \|\| inputs\.adapter == 'claude'\) && \(needs\.run-api-key\.outputs\.handoff == 'true'/u,
    "_three-leg-stage.yml run-subscription must scope handoff fallback strictly to claude adapter",
  );
});
