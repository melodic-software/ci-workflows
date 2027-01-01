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
const { flattenSteps } = require("./workflow-steps.cjs");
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
        sandbox: { workspaceDir: workspace, readOnlyPaths: [], mode: "external" },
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
  const checkouts = flattenSteps(agentJob.steps).filter((step) =>
    /^actions\/checkout@/u.test(step.uses ?? ""),
  );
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
  const runs = (stageOutputs) => {
    const trusted = evaluate(research["resolve-config"].outputs["trusted-issue-context"], {
      steps: { stage: { outputs: stageOutputs } },
    });
    return evaluate(research["research-issue"].if, resolved({ "trusted-issue-context": trusted }));
  };
  assert.equal(runs({ "trusted-issue-context": "true" }), true);
  assert.equal(runs({ "trusted-issue-context": "false" }), false);
  assert.equal(runs({}), false, "a collection step that did not run proves nothing");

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
  assert.match(comment("untrusted-author"), /only for issues by trusted people/u);
  assert.match(
    comment("untrusted-author"),
    /private repository it needs an issue that only people wrote/u,
  );
  assert.doesNotMatch(comment("untrusted-author"), /Re-apply the label/u);
  assert.match(comment("max-turns"), /Re-apply the label/u);
  assert.match(comment("incomplete"), /open no web page/u);
  assert.doesNotMatch(comment("max-turns"), /open no web page/u);
});

const PERSON = { type: "User", login: "listed-person", id: 2 };
const BOT = { type: "Bot", login: "melodic-automation-lanes[bot]", id: 337595936 };
const OUTSIDER = { __typename: "User", login: "outsider", databaseId: 99 };
const editors = (...types) => ({
  totalCount: types.length,
  nodes: types.map((type) => ({ editor: type && { __typename: type } })),
});
const renames = (...types) => ({
  filteredCount: types.length,
  nodes: types.map((type) => ({ actor: type && { __typename: type } })),
});
const PRIVATE = { visibility: "private" };

async function stageContext({
  mode = "research",
  repository = PRIVATE,
  issue = {},
  history = {},
  comments = [],
  reads = [],
}) {
  const { stageInvestigationContext } = await import("./automation-investigation-ops.mjs");
  const outputs = {};
  const contextDir = makeTemporaryDirectory("research-context-");
  const numbered = comments.map((comment, index) => ({
    databaseId: index + 1,
    author: LISTED_PERSON,
    authorAssociation: "MEMBER",
    createdAt: "2026-01-01T00:00:00Z",
    lastEditedAt: null,
    bodyText: comment.body,
    app: null,
    edits: editors(),
    ...comment,
  }));
  await stageInvestigationContext({
    github: {
      graphql: async (query) => {
        const isHistory = query.includes("RENAMED_TITLE_EVENT");
        reads.push(isHistory ? "edits" : "text");
        return {
          repository: {
            issue: isHistory
              ? {
                  userContentEdits: editors(),
                  timelineItems: renames(),
                  comments: {
                    nodes: numbered
                      .filter(({ edits }) => edits)
                      .map(({ databaseId, edits }) => ({ databaseId, userContentEdits: edits })),
                  },
                  ...history,
                }
              : { comments: { pageInfo: { hasPreviousPage: false }, nodes: numbered } },
          },
        };
      },
      rest: {
        issues: {
          get: async () => {
            reads.push("text");
            return {
              data: {
                title: "Question",
                body: "Body",
                body_text: "Body",
                labels: [{ name: "from-a-bot" }],
                user: PERSON,
                author_association: "MEMBER",
                performed_via_github_app: null,
                ...issue,
              },
            };
          },
          listComments: async () => {
            reads.push("text");
            return {
              data: numbered.map(({ databaseId, app }) => ({
                id: databaseId,
                performed_via_github_app: app,
              })),
            };
          },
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
  const file = path.join(contextDir, "context.json");
  return {
    trusted: outputs["trusted-issue-context"],
    context: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null,
  };
}

const NOT_PUBLIC = [PRIVATE, { visibility: "internal" }, {}, undefined];

test("outside public repositories the web agent gets no issue that a bot wrote or changed", async () => {
  for (const [name, change] of Object.entries({
    "bot author": { issue: { user: BOT } },
    "posted through an app": { issue: { performed_via_github_app: { slug: "some-app" } } },
    "unknown posting app": { issue: { performed_via_github_app: undefined } },
    "body edited by a bot": { history: { userContentEdits: editors("User", "Bot", "User") } },
    "body edited by a deleted account": { history: { userContentEdits: editors(null) } },
    "more edits than were read": {
      history: { userContentEdits: { ...editors("User"), totalCount: 101 } },
    },
    "unreadable edits": { history: { userContentEdits: null } },
    "title changed by a bot": { history: { timelineItems: renames("User", "Bot") } },
    "more title changes than were read": {
      history: { timelineItems: { ...renames("User"), filteredCount: 101 } },
    },
    "unreadable title changes": { history: { timelineItems: null } },
  })) {
    for (const repository of NOT_PUBLIC) {
      const refused = await stageContext({ ...change, repository });
      assert.deepEqual(refused, { trusted: "false", context: null }, name);
    }
    const inPublic = await stageContext({ ...change, repository: { visibility: "public" } });
    assert.equal(inPublic.trusted, "true", name);
  }
});

test("outside public repositories the web agent gets only text that people wrote and edited", async () => {
  const comments = [
    { body: "By a person" },
    { body: "Edited by a person", edits: editors("User") },
    { body: "By a bot", author: LANES_BOT },
    { body: "Edited by a bot", edits: editors("User", "Bot") },
    { body: "Posted through an app", app: { slug: "some-app" } },
    { body: "Without a record of edits", edits: null },
  ];
  const history = { userContentEdits: editors("User"), timelineItems: renames("User") };
  for (const repository of NOT_PUBLIC) {
    const { trusted, context } = await stageContext({ repository, history, comments });
    assert.equal(trusted, "true");
    assert.deepEqual(
      context.comments.map(({ body }) => body),
      ["By a person", "Edited by a person"],
    );
    assert.equal(context.comments_not_shown, 4);
    assert.equal(context.explore_artifact, undefined);
    assert.equal(context.labels, undefined);
  }

  for (const [mode, repository] of [
    ["research", { visibility: "public" }],
    ["explore", PRIVATE],
  ]) {
    const { context } = await stageContext({ mode, repository, history, comments });
    assert.equal(context.comments.length, comments.length, mode);
    assert.deepEqual(context.labels, ["from-a-bot"], mode);
    assert.equal(context.explore_artifact, mode === "research" ? "# Findings" : undefined);
  }
});

test("the edits are read after all text, so an edit made in between is seen", async () => {
  const reads = [];
  await stageContext({ comments: [{ body: "By a person" }], reads });
  assert.deepEqual([...new Set(reads)], ["text", "edits"]);
  assert.equal(reads.indexOf("edits"), reads.length - 1);
});

test("research never reads an outsider's issue or comment, in any repository", async () => {
  const issue = { user: { type: "User", login: "outsider", id: 99 }, author_association: "NONE" };
  const comments = [
    { body: "By a person" },
    { body: "By an outsider", author: OUTSIDER, authorAssociation: "NONE" },
    {
      body: "By a new account under the reporter's old name",
      author: { ...OUTSIDER, login: PERSON.login },
      authorAssociation: "NONE",
    },
    { body: "By an unknown bot", author: { __typename: "Bot", login: "other", databaseId: 5 } },
  ];
  for (const repository of [{ visibility: "public" }, ...NOT_PUBLIC]) {
    assert.deepEqual(await stageContext({ repository, issue }), {
      trusted: "false",
      context: null,
    });
    const relayed = { body: "<!-- automation-intake:v1 -->\nFrom a visitor" };
    assert.equal((await stageContext({ repository, issue: relayed })).trusted, "false");
    const { context } = await stageContext({ repository, comments });
    assert.deepEqual(
      context.comments.map(({ body }) => body),
      ["By a person"],
    );
  }
});

test("a published report loads nothing and shows the address of each link", async () => {
  const { stageInvestigationFiles } = await import("./automation-investigation-files.mjs");
  const directory = makeTemporaryDirectory("research-report-");
  const publish = (text) => {
    writeFiles(directory, { "art.json": JSON.stringify({ markdown: text, summary: text }) });
    const outputs = {};
    stageInvestigationFiles({
      core: { setOutput: (key, value) => (outputs[key] = value) },
      env: { STAGE_DIR: directory, ARTIFACT_DIR: directory, RESEARCH_ART: "art.json" },
    });
    const { summary } = JSON.parse(outputs.summaries)["research.md"];
    assert.equal(fs.readFileSync(path.join(directory, "research.md"), "utf8"), `${summary}\n`);
    return summary;
  };
  for (const [written, published] of [
    ["![a](https://a.example/x)", "! [a] (https://a.example/x)"],
    [
      "[![a](https://a.example/x)](https://a.example/y)",
      "[! [a] (https://a.example/x)] (https://a.example/y)",
    ],
    ["![a][b]\n\n[b]: https://a.example/x", "! [a][b]\n\n[b] : https://a.example/x"],
    ['<img src="https://a.example/x">', '< img src="https://a.example/x">'],
    ["<IMG\nSRC='https://a.example/x'>", "< IMG\nSRC='https://a.example/x'>"],
    ["<!-- hidden -->", "< !-- hidden -->"],
    ["</details>", "< /details>"],
    ["```mermaid\nA\n```", "```text\nA\n```"],
    ["> ~~~ GeoJSON\n> {}\n> ~~~", "> ~~~ text\n> {}\n> ~~~"],
    ["```&#109;ermaid\nA\n```", "```text\nA\n```"],
    ["[text](https://a.example/x)", "[text] (https://a.example/x)"],
    ["See <https://a.example/x>.", "See https://a.example/x."],
    ["`![a](https://a.example/x)`", "`! [a] (https://a.example/x)`"],
    ["```js\n![a](https://a.example/x)\n```", "```js\n! [a] (https://a.example/x)\n```"],
  ]) {
    assert.equal(publish(written), published);
  }
  const harmless = "Use `a < b` [1], see https://a.example/x.\n\n```js\nlet a = 1 < 2;\n```";
  assert.equal(publish(harmless), harmless);
});
