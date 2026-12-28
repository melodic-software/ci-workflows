"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { readAssignments } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { escapeData } = require("../../scripts/workflow-commands.cjs");
const { LANE, PUSH_ALLOWED, writableCheckout } = require("./admission-fixtures.cjs");

const REPOSITORY = "owner/project";
const READ_ONLY = { enabled: true, allowedEffects: ["read-only"] };
const MATCH = { head: { repo: { full_name: REPOSITORY }, ref: "automation/ad-hoc-tidy-code-1" } };
const FORK = {
  head: { ...MATCH.head, repo: { full_name: "fork/project" } },
  user: { login: "contributor", type: "User" },
  author_association: "MEMBER",
};
const PULLS_OVER_ONE_PAGE = 101;
const OTHER = { head: { repo: MATCH.head.repo, ref: "feature" } };

async function prepare(t, { config, mode = "pr", pulls = [], options = {}, env = {} }) {
  const { countOpenPullRequests, runPrepare } = await import("./prepare.mjs");
  const root = makeTemporaryDirectory("ad-hoc-admission-");
  const workspace = writableCheckout(config);
  const summary = path.join(root, "summary");
  const output = path.join(root, "outputs");
  const context = path.join(root, "context");
  const requests = t.mock.fn(async (url) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, `/repos/${REPOSITORY}/pulls`);
    assert.equal(searchParams.get("state"), "open");
    const size = Number(searchParams.get("per_page"));
    const start = (Number(searchParams.get("page")) - 1) * size;
    return Response.json(pulls.slice(start, start + size));
  });
  await runPrepare({
    countOpenPrs: (args) => countOpenPullRequests({ ...args, fetchImpl: requests }),
    resolveBaseSha: async ({ fallbackSha, baseBranch }) => {
      assert.equal(baseBranch, "main", "a refused push must not look up another branch");
      return fallbackSha;
    },
    env: {
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "tidy-code",
      MODE: mode,
      HEAD_SHA: "a".repeat(40),
      BROKER_URL: "https://broker.example",
      BROKER_AUDIENCE: "lanes",
      GH_TOKEN: "test-token",
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      CONTEXT_DIR: context,
      OPTIONS_JSON: JSON.stringify(options),
      ...env,
    },
  });
  const outputs = readAssignments(fs.readFileSync(output, "utf8"));
  return { outputs, summary, context, calls: requests.mock.callCount() };
}

function assertRefused({ outputs, context, summary }, reason) {
  assert.equal(outputs["should-run"], "false");
  assert.equal(outputs["can-publish"], "false");
  assert.equal(outputs["artifact-name"], "");
  assert.equal(fs.existsSync(context), false);
  const message = outputs["skip-reason"];
  assert.match(message, reason);
  assert.match(message, /Fix: .+Not a fix: /u);
  assert.ok(fs.readFileSync(summary, "utf8").includes(message));
}

for (const mode of ["draft-pr", "pr"]) {
  test(`${mode} runs beside a backlog that other tools opened`, async (t) => {
    const result = await prepare(t, {
      mode,
      config: { workAdmission: { enabled: true, highWater: 1 } },
      pulls: Array(PULLS_OVER_ONE_PAGE).fill(OTHER),
      options: { "max-open-prs": 1 },
    });
    assert.equal(result.outputs["can-publish"], "true");
    assert.equal(result.calls, 2);
  });

  test(`${mode} checks the push grant before listing PRs`, async (t) => {
    const result = await prepare(t, {
      mode,
      config: { capabilities: { [LANE]: READ_ONLY } },
      env: { BASE_BRANCH: "release" },
      options: { capabilities: { [LANE]: PUSH_ALLOWED } },
    });
    assertRefused(result, /branch-push/u);
    assert.equal(result.calls, 0);
  });
}

const OPEN_PR_OFF = { "open-pr": { enabled: false, effect: "pull-request-write" } };
for (const [name, grant] of Object.entries({
  "without the effect": { ...PUSH_ALLOWED, allowedEffects: ["branch-push"] },
  "with the activity off": { ...PUSH_ALLOWED, activities: OPEN_PR_OFF },
})) {
  test(`a run that could push a branch but not open its pull request is refused, ${name}`, async (t) => {
    const config = { capabilities: { [LANE]: grant } };
    assertRefused(await prepare(t, { config }), /pull-request-write.*open-pr/u);
  });
}

test("open cloud PRs of the same capability stop the next run at max-open-prs", async (t) => {
  const result = await prepare(t, { pulls: [OTHER, MATCH], options: { "max-open-prs": 1 } });
  assertRefused(result, /open-pr-limit-reached \(1\/1\)/u);
});

test("a fork cannot use up the cloud limit with a matching branch name", async (t) => {
  const result = await prepare(t, { pulls: [FORK], options: { "max-open-prs": 1 } });
  assert.equal(result.outputs["can-publish"], "true");
});

test("readonly needs neither push authorization nor a PR count", async (t) => {
  const result = await prepare(t, {
    mode: "readonly",
    config: { capabilities: { [LANE]: READ_ONLY } },
    env: { BROKER_URL: "" },
    pulls: [MATCH],
  });
  assert.equal(result.outputs["should-run"], "true");
  assert.equal(result.outputs["can-publish"], "false");
  assert.equal(result.calls, 0);
});

test("a missing broker emits the refusal reason as a notice without listing PRs", async (t) => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  const isTestRunnerReport = (chunk) => typeof chunk !== "string";
  t.mock.method(process.stdout, "write", (chunk, ...rest) =>
    isTestRunnerReport(chunk) ? write(chunk, ...rest) : lines.push(chunk) > 0,
  );
  const result = await prepare(t, { env: { BROKER_AUDIENCE: "" } });
  assertRefused(result, /broker-not-configured/u);
  const message = escapeData(result.outputs["skip-reason"]);
  assert.deepEqual(lines, [`::notice title=Ad-hoc run refused::${message}\n`]);
  assert.equal(result.calls, 0);
});

test("a missing default-branch policy cannot grant a push", async (t) => {
  const result = await prepare(t, { env: { GITHUB_WORKSPACE: makeTemporaryDirectory("empty-") } });
  assertRefused(result, /push-policy-missing/u);
  assert.equal(result.calls, 0);
});

test("failure to read the open PRs cannot admit a write run", async (t) => {
  await assert.rejects(prepare(t, { env: { GH_TOKEN: "" } }), /Cannot count open PRs/u);
});

const withPushActivity = (activity) => ({
  [LANE]: { enabled: true, activities: { "publish-branch": activity } },
});

for (const [label, capabilities] of [
  ["no explicit opt-in", {}],
  ["disabled capability", { [LANE]: { ...PUSH_ALLOWED, enabled: false } }],
  ["restrictive alias", { [LANE]: PUSH_ALLOWED, "ad-hoc": READ_ONLY }],
  ["disabled activity", withPushActivity({ enabled: false, effect: "branch-push" })],
  ["read-only activity", withPushActivity({ effect: "read-only" })],
]) {
  test(`the broker cannot authorize a push with ${label}`, async (t) => {
    assertRefused(await prepare(t, { config: { capabilities } }), /branch-push/u);
  });
}

test("explicit stage enrollment permits the broker's default push activity", async (t) => {
  const result = await prepare(t, {
    config: { capabilities: {}, stages: { "ad-hoc": { enabled: true } } },
  });
  assert.equal(result.outputs["can-publish"], "true");
});

test("explicit stage grants resolve aliases in broker precedence order", async () => {
  const { explicitlyEnablesStage } = await import("./pull-request-admission.mjs");
  const stage = "spec-verify";
  const execution = { stageOverrides: { specVerify: { enabled: true } } };
  assert.equal(explicitlyEnablesStage({ execution }, stage), true);
  execution.stages = { [stage]: { enabled: false } };
  assert.equal(explicitlyEnablesStage({ execution }, stage), false);
  const stages = { specVerify: { enabled: true } };
  assert.equal(explicitlyEnablesStage({ execution, stages }, stage), true);
});
