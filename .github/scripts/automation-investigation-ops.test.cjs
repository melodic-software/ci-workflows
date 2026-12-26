"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("emitInvestigationEvents strips both exploration and research labels when COMMAND_LABEL is all", async () => {
  const { emitInvestigationEvents } = await loadEsm("automation-investigation-ops.mjs");
  const dir = makeTemporaryDirectory("inv-emit-all-");
  const removed = [];
  const comments = [];
  const summaryPath = path.join(dir, "inv-summary.json");
  await emitInvestigationEvents({
    github: {
      paginate: async (method) =>
        method === "repoLabels"
          ? [{ name: "explored" }, { name: "researched" }]
          : [{ name: "needs-exploration" }, { name: "needs-research" }],
      rest: {
        issues: {
          listLabelsForRepo: "repoLabels",
          listLabelsOnIssue: "issueLabels",
          addLabels: async () => ({}),
          createComment: async ({ body }) => {
            comments.push(body);
          },
          removeLabel: async ({ name }) => {
            removed.push(name);
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, runId: 77 },
    core: { setOutput() {}, warning() {} },
    env: {
      ISSUE_NUMBER: "55",
      COMMAND_LABEL: "all",
      EVENTS: "",
      EXPLORE_OUTCOME: "failure",
      EXPLORE_FAILURE_CLASS: "max-turns",
      RUN_EXPLORE: "true",
      RUN_RESEARCH: "true",
      SUMMARY_PAYLOAD: summaryPath,
    },
  });
  assert.deepEqual(removed, ["needs-exploration", "needs-research"]);
  assert.equal(comments.length, 1);
});

test("automation-investigation-plan-phases.sh requires both STAGE_ENABLED and INVESTIGATION_ENABLED", () => {
  const dir = makeTemporaryDirectory("inv-plan-phases-");
  const planScript = path.join(__dirname, "automation-investigation-plan-phases.sh");
  const runPlan = (stageEnabled, invEnabled) => {
    const out = path.join(dir, `plan-${stageEnabled}-${invEnabled}`);
    fs.writeFileSync(out, "");
    const res = spawnSync("bash", [planScript], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: out,
        ISSUE_NUMBER: "55",
        COMMAND_LABEL: "needs-exploration",
        STAGE_ENABLED: stageEnabled,
        INVESTIGATION_ENABLED: invEnabled,
      },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return fs.readFileSync(out, "utf8");
  };
  assert.match(runPlan("false", "true"), /^enabled=false$/mu);
  assert.match(runPlan("true", "false"), /^enabled=false$/mu);
  assert.match(runPlan("true", "true"), /^enabled=true$/mu);
});

test("publish-investigation action wires failure env vars and runs emit when agent fails with empty events", () => {
  const action = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/publish-investigation/action.yml"), "utf8"),
  );
  const emitStep = action.runs.steps.find((s) => s.id === "emit");
  assert.ok(emitStep);
  assert.match(emitStep.if, /explore-outcome == 'failure'/u);
  assert.match(emitStep.if, /research-outcome == 'failure'/u);
  for (const key of [
    "EXPLORE_OUTCOME",
    "RESEARCH_OUTCOME",
    "EXPLORE_FAILURE_CLASS",
    "RESEARCH_FAILURE_CLASS",
    "RUN_EXPLORE",
    "RUN_RESEARCH",
  ]) {
    assert.ok(emitStep.env[key], `missing ${key} in publish-investigation emit env`);
  }
});
