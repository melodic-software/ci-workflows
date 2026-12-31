"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const PUBLIC_REPOSITORY = {
  repo: { owner: "acme", repo: "demo" },
  payload: { repository: { visibility: "public" } },
};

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

  for (const [runExplore, runResearch, expectedRemoved] of [
    ["true", "false", ["needs-exploration"]],
    ["false", "true", ["needs-research"]],
  ]) {
    const partialRemoved = [];
    await emitInvestigationEvents({
      github: {
        paginate: async () => [{ name: "needs-exploration" }, { name: "needs-research" }],
        rest: {
          issues: {
            listLabelsForRepo: "repoLabels",
            listLabelsOnIssue: "issueLabels",
            addLabels: async () => ({}),
            createComment: async () => ({}),
            removeLabel: async ({ name }) => {
              partialRemoved.push(name);
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" }, runId: 78 },
      core: { setOutput() {}, warning() {} },
      env: {
        ISSUE_NUMBER: "55",
        COMMAND_LABEL: "all",
        EVENTS: "explored",
        RUN_EXPLORE: runExplore,
        RUN_RESEARCH: runResearch,
        SUMMARY_PAYLOAD: path.join(dir, `inv-summary-${runExplore}-${runResearch}.json`),
      },
    });
    assert.deepEqual(
      partialRemoved,
      expectedRemoved,
      `RUN_EXPLORE=${runExplore}, RUN_RESEARCH=${runResearch}`,
    );
  }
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

test("publish-investigation action wires failure env vars, runs emit on failure, and uses only declared resolve-workflow-options outputs", () => {
  const actionRaw = fs.readFileSync(
    path.join(__dirname, "../actions/publish-investigation/action.yml"),
    "utf8",
  );
  const action = parseWorkflow(actionRaw);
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

  const rwo = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/resolve-workflow-options/action.yml"), "utf8"),
  );
  const declaredOutputs = new Set(Object.keys(rwo.outputs || {}));
  for (const match of actionRaw.matchAll(/steps\.opts\.outputs\.([a-z0-9-]+)/gu)) {
    assert.ok(
      declaredOutputs.has(match[1]),
      `publish-investigation references undeclared resolve-workflow-options output '${match[1]}'`,
    );
  }

  for (const [file, outcomeKey, failureKey, runKey] of [
    ["explore.yml", "explore-outcome", "explore-failure-class", "run-explore"],
    ["research.yml", "research-outcome", "research-failure-class", "run-research"],
  ]) {
    const wf = parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8"));
    const pubStep = wf.jobs["publish-investigation"].steps.find((s) => s.id === "publish");
    const optsJson = String(pubStep?.with?.["options-json"] || "");
    assert.match(optsJson, new RegExp(`"${outcomeKey}"`, "u"), `${file} missing ${outcomeKey}`);
    assert.match(optsJson, new RegExp(`"${failureKey}"`, "u"), `${file} missing ${failureKey}`);
    assert.match(optsJson, new RegExp(`"${runKey}"`, "u"), `${file} missing ${runKey}`);
  }
});

test("exploration and research of one issue give their artifacts different names in one run", async () => {
  const { stageInvestigationContext } = await loadEsm("automation-investigation-ops.mjs");
  const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
  const issue = {
    number: 42,
    title: "Task",
    body: "Body",
    body_text: "Body",
    labels: [],
    user: { type: "User", login: "member" },
    author_association: "MEMBER",
  };
  const comments = { pageInfo: { hasPreviousPage: false }, nodes: [] };
  const contextNames = [];
  for (const mode of ["explore", "research"]) {
    await stageInvestigationContext({
      github: {
        graphql: async () => ({ repository: { issue: { comments } } }),
        rest: { issues: { get: async () => ({ data: issue }) } },
      },
      context: PUBLIC_REPOSITORY,
      core: {
        setOutput: (name, value) => name === "artifact-name" && contextNames.push(value),
        warning() {},
        info() {},
      },
      env: {
        STANDARDS_DIR,
        ISSUE_NUMBER: "42",
        INVESTIGATION_MODE: mode,
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: makeTemporaryDirectory(`inv-names-${mode}-`),
      },
      execFileSyncFn: () => "[]",
    });
  }
  assert.deepEqual(contextNames, [
    "automation-investigation-context-explore-42-1",
    "automation-investigation-context-research-42-1",
  ]);

  const action = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/publish-investigation/action.yml"), "utf8"),
  );
  const telemetry = action.runs.steps.find(({ id }) => id === "emit-telemetry");
  const telemetryName = (label) =>
    JSON.parse(
      evaluate(telemetry.with["options-json"], {
        inputs: { "issue-number": "42", traceparent: "" },
        github: { run_id: "7", run_attempt: "1" },
        steps: {
          opts: { outputs: { "command-label": label } },
          ...Object.fromEntries(
            ["stage", "scan", "publish_explore", "publish_research", "emit"].map((id) => [
              id,
              { outcome: "success", outputs: {} },
            ]),
          ),
        },
      }),
    )["artifact-name"];
  assert.notEqual(telemetryName("needs-exploration"), telemetryName("needs-research"));
});

test("stageInvestigationContext stages trusted explore.md in research mode via downloadIssueArtifacts and honors GH_ARTIFACTS_DISABLED", async () => {
  const { stageInvestigationContext } = await loadEsm("automation-investigation-ops.mjs");
  const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
  const dir = makeTemporaryDirectory("inv-research-artifacts-");
  const github = {
    graphql: async () => ({
      repository: { issue: { comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } } },
    }),
    rest: {
      issues: {
        get: async () => ({
          data: {
            number: 42,
            title: "Research task",
            body: "Body",
            body_text: "Body",
            labels: [],
            user: { type: "User", login: "member" },
            author_association: "MEMBER",
          },
        }),
      },
    },
  };
  const fakeArtifacts = JSON.stringify([
    {
      number: 1,
      name: "explore.md",
      body: "# Findings\n<!-- hidden -->\nVerified.",
      creator: { login: "melodic-automation-lanes[bot]" },
      updatedByActor: null,
    },
    {
      number: 2,
      name: "explore.md",
      body: "# Tampered",
      creator: { login: "melodic-automation-lanes[bot]" },
      updatedByActor: { login: "outsider" },
    },
    {
      number: 3,
      name: "research.md",
      body: "# Old research",
      creator: { login: "melodic-automation-lanes[bot]" },
      updatedByActor: null,
    },
  ]);

  const ctxDir = path.join(dir, "research-on");
  await stageInvestigationContext({
    github,
    context: PUBLIC_REPOSITORY,
    core: { setOutput() {}, warning() {}, info() {} },
    env: {
      STANDARDS_DIR,
      ISSUE_NUMBER: "42",
      COMMAND_LABEL: "needs-research",
      INVESTIGATION_MODE: "research",
      RUN_ATTEMPT: "1",
      CONTEXT_DIR: ctxDir,
      GH_TOKEN: "tok",
    },
    execFileSyncFn: () => fakeArtifacts,
  });
  assert.equal(fs.existsSync(path.join(ctxDir, "explore.md")), true);
  assert.equal(fs.existsSync(path.join(ctxDir, "research.md")), false);
  const ctx = JSON.parse(fs.readFileSync(path.join(ctxDir, "context.json"), "utf8"));
  assert.deepEqual(ctx.staged_artifacts, ["explore.md"]);
  assert.match(ctx.explore_artifact, /Verified\./u);
  assert.doesNotMatch(ctx.explore_artifact, /Tampered|hidden/u);

  const disabledDir = path.join(dir, "research-disabled");
  await stageInvestigationContext({
    github,
    context: PUBLIC_REPOSITORY,
    core: { setOutput() {}, warning() {}, info() {} },
    env: {
      STANDARDS_DIR,
      ISSUE_NUMBER: "42",
      COMMAND_LABEL: "needs-research",
      INVESTIGATION_MODE: "research",
      RUN_ATTEMPT: "1",
      CONTEXT_DIR: disabledDir,
      GH_TOKEN: "tok",
      GH_ARTIFACTS_DISABLED: "true",
    },
    execFileSyncFn: () => {
      throw new Error("should not call gh when GH_ARTIFACTS_DISABLED=true");
    },
  });
  assert.equal(fs.existsSync(path.join(disabledDir, "explore.md")), false);
});
