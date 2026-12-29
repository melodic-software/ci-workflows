"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { git, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LANES_BOT, LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", name), "utf8"));

const research = readWorkflow("research.yml").jobs;
const partitioned = readWorkflow("_partitioned-agent-stage.yml").jobs;
const agentJob = readWorkflow("_execute-agent.yml").jobs["run-agent"];
const agentStep = (id) => agentJob.steps.find((step) => step.id === id);

const render = (expression, contexts) =>
  evaluate(
    String(expression)
      .replaceAll("\\", "\\\\")
      .replace(/matrix\.partition\.\w+/gu, "''"),
    contexts,
  );

const resolved = (outputs) => ({
  needs: {
    "resolve-config": {
      outputs: {
        enabled: "true",
        "run-research": "true",
        "existing-fix-pivot": "false",
        "trusted-issue-context": "true",
        ...outputs,
      },
    },
    "research-issue": { result: "skipped", outputs: {} },
  },
});

async function resolveAgentOptions(leg) {
  const { resolveWorkflowOptions } = await import("#actions/resolve-workflow-options/resolve.ts");
  const callerOptions = render(research["research-issue"].with["options-json"], {
    ...resolved({ provider: "claude" }),
    github: { sha: "a".repeat(40) },
  });
  const needs = {
    "run-primary": { outputs: {} },
    "select-fallback-partitions": {
      outputs: {
        "fallback-credential-kind": "fallback",
        "fallback-provider": "anthropic",
        "fallback-tool-profile": JSON.parse(callerOptions)["tool-profile"],
      },
    },
  };
  return resolveWorkflowOptions({
    optionsJson: render(partitioned[leg].with["options-json"], {
      needs,
      inputs: { "options-json": callerOptions, "stage-flags": "partitions=1" },
    }),
    defaultsJson: agentStep("opts").with["defaults-json"],
  });
}

test("both credential legs of research start Claude with web tools and without shell, edit or write", async () => {
  const { resolveToolConstraints } = await import(
    "#actions/run-automation-core/commands/provider-fallback.ts"
  );
  const { HARNESS_DRIVERS } = await import("#automation-core/agent-execution");
  for (const leg of ["run-primary", "run-fallback"]) {
    const options = await resolveAgentOptions(leg);
    const workspace = makeTemporaryDirectory("research-options-");
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: {
        promptPath: "research.md",
        workingDir: workspace,
        stage: "research",
        model: "claude-opus",
        maxTurns: 1,
        ...resolveToolConstraints({
          toolProfile: options["tool-profile"],
          tools: options.tools,
          allowedTools: options["allowed-tools"],
          disallowedTools: options["disallowed-tools"],
        }),
        permissionMode: options["permission-mode"],
        sandbox: {
          workspaceDir: workspace,
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "external",
        },
        traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
        credential: {
          provider: "env",
          authMode: "oauth-secret",
          envVar: "CLAUDE_CODE_OAUTH_TOKEN",
          secretName: "CLAUDE_CODE_OAUTH_TOKEN",
          value: "not-a-real-token",
        },
      },
      promptText: "Research.",
    });
    prepared.cleanup();
    const { args } = prepared;
    assert.deepEqual(
      args[args.indexOf("--tools") + 1].split(",").toSorted(),
      ["Glob", "Grep", "Read", "WebFetch", "WebSearch"],
      leg,
    );
  }
});

test("no job on the path to the research agent holds a write token", () => {
  for (const [name, job] of Object.entries({
    "research-issue": research["research-issue"],
    "run-primary": partitioned["run-primary"],
    "run-fallback": partitioned["run-fallback"],
    "run-agent": agentJob,
  })) {
    assert.deepEqual(job.permissions, { contents: "read" }, name);
  }
  const checkouts = agentJob.steps.filter((step) => /^actions\/checkout@/u.test(step.uses ?? ""));
  assert.ok(checkouts.length > 0);
  for (const step of checkouts) assert.equal(step.with["persist-credentials"], false, step.name);
});

test("research gets a checkout in a public repository only, and other agents get it everywhere", () => {
  const checksOut = (profile, repository) =>
    evaluate(agentStep("checkout").if, {
      steps: { opts: { outputs: { "tool-profile": profile } } },
      github: { event: { repository } },
    });
  assert.equal(checksOut("readonly-research", { visibility: "public" }), true);
  for (const repository of [{ visibility: "private" }, { visibility: "internal" }, {}, undefined]) {
    assert.equal(checksOut("readonly-research", repository), false, JSON.stringify(repository));
    assert.equal(checksOut("", repository), true);
    assert.equal(checksOut("readonly-inspect", repository), true);
  }
});

test("a withheld checkout empties the workspace before anything else reads it", () => {
  const { steps } = agentJob;
  const at = steps.findIndex((step) => step.with?.script === "agent-stage-empty-workspace.sh");
  assert.equal(steps[at - 1], agentStep("checkout"));
  for (const [outcome, runs] of [
    ["skipped", true],
    ["success", false],
  ]) {
    assert.equal(evaluate(steps[at].if, { steps: { checkout: { outcome } } }), runs);
  }

  const workspace = makeTemporaryDirectory("research-workspace-");
  git(workspace, "init", "--quiet");
  writeFiles(workspace, { "src/private.ts": "secret", ".hidden/private": "secret" });
  const script = (name) =>
    spawnSync("bash", [path.join(__dirname, name)], {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, GITHUB_WORKSPACE: workspace },
    });
  const emptied = script("agent-stage-empty-workspace.sh");
  assert.equal(emptied.status, 0, emptied.stderr);
  assert.deepEqual(fs.readdirSync(workspace), [".git"]);
  assert.match(git(workspace, "rev-parse", "HEAD"), /^[0-9a-f]{40}/u);
  assert.equal(script("agent-stage-exclude-context.sh").status, 0);
});

test("research runs only for trusted issue text, and the refusal says why", async () => {
  const runs = (outputs) => evaluate(research["research-issue"].if, resolved(outputs));
  assert.equal(runs({}), true);
  assert.equal(runs({ "trusted-issue-context": "false" }), false);
  assert.equal(runs({ "trusted-issue-context": "" }), false);

  const publish = research["publish-investigation"].steps.find((step) => step.id === "publish");
  const failureClass = (outputs) =>
    JSON.parse(evaluate(publish.with["options-json"], resolved(outputs)))["research-failure-class"];
  assert.equal(failureClass({ "trusted-issue-context": "false" }), "untrusted-author");
  assert.equal(failureClass({}), "");
  assert.equal(
    failureClass({ "trusted-issue-context": "false", "existing-fix-pivot": "true" }),
    "",
  );

  const { buildInvestigationFailureComment } = await import(
    "./automation-investigation-failure.mjs"
  );
  const comment = (researchFailureClass) =>
    buildInvestigationFailureComment({
      commandLabel: "needs-research",
      runResearch: true,
      researchFailureClass,
    });
  assert.match(comment("untrusted-author"), /only when trusted people/u);
  assert.doesNotMatch(comment("untrusted-author"), /Re-apply the label/u);
  assert.match(comment("max-turns"), /Re-apply the label/u);
});

test("in a private repository research gets what people wrote, not what bots derived from the code", async () => {
  const { stageInvestigationContext } = await import("./automation-investigation-ops.mjs");
  const at = { createdAt: "2026-01-01T00:00:00Z", lastEditedAt: null, authorAssociation: "MEMBER" };
  const comments = [
    { ...at, databaseId: 1, author: LISTED_PERSON, body: "By a person", bodyText: "By a person" },
    { ...at, databaseId: 2, author: LANES_BOT, body: "By a bot", bodyText: "By a bot" },
  ];
  const stage = async (mode, repository) => {
    const outputs = {};
    const contextDir = makeTemporaryDirectory("research-context-");
    await stageInvestigationContext({
      github: {
        graphql: async () => ({
          repository: {
            issue: { comments: { pageInfo: { hasPreviousPage: false }, nodes: comments } },
          },
        }),
        rest: {
          issues: {
            get: async () => ({
              data: {
                title: "Question",
                body: "Body",
                body_text: "Body",
                labels: [],
                user: { type: "User", login: "listed-person", id: 2 },
                author_association: "MEMBER",
              },
            }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" }, payload: { repository } },
      core: { setOutput: (key, value) => (outputs[key] = value), warning() {}, info() {} },
      env: {
        STANDARDS_DIR,
        ISSUE_NUMBER: "42",
        COMMAND_LABEL: "needs-research",
        INVESTIGATION_MODE: mode,
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: contextDir,
        GH_TOKEN: "tok",
      },
      execFileSyncFn: () =>
        JSON.stringify([
          {
            number: 1,
            name: "explore.md",
            body: "# Findings",
            creator: { login: "melodic-automation-lanes[bot]" },
            updatedByActor: null,
          },
        ]),
    });
    const context = JSON.parse(fs.readFileSync(path.join(contextDir, "context.json"), "utf8"));
    assert.equal(outputs["trusted-issue-context"], "true");
    return [context.comments.map((comment) => comment.body), context.explore_artifact];
  };
  assert.deepEqual(await stage("research", { visibility: "public" }), [
    ["By a person", "By a bot"],
    "# Findings",
  ]);
  for (const repository of [{ visibility: "private" }, { visibility: "internal" }, undefined]) {
    assert.deepEqual(await stage("research", repository), [["By a person"], undefined]);
  }
  assert.deepEqual((await stage("explore", { visibility: "private" }))[0], [
    "By a person",
    "By a bot",
  ]);
});
