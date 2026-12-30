"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const gate = require("../automerge-dependabot/gate.cjs");
const { reviewActions } = require("../automerge-dependabot/review-run-fixtures.cjs");
const dependabot = require("./dependabot.mjs");
const reconcile = require("./reconcile.mjs");

const CONTEXT = { repo: { owner: "melodic-software", repo: "ci-workflows" } };
const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

const V3_POLICY = JSON.stringify({
  version: 3,
  autoMerge: {
    ecosystems: ["github-actions", "npm"],
    reviewOnly: [{ repository: "melodic-software/ci-workflows", dependency: "critical-auth" }],
  },
  trustTiers: {
    own: {
      autoMergeUpdates: ["patch", "zero-minor", "minor"],
      majorGate: "ai-review",
      skipAiReview: true,
      ecosystems: { "github-actions": ["melodic-software/*"], npm: ["@melodic-software/*"] },
    },
    platform: {
      autoMergeUpdates: ["patch", "zero-minor", "minor"],
      majorGate: "ai-review",
      skipAiReview: true,
      ecosystems: { "github-actions": ["actions/*"], npm: [] },
    },
    ecosystem: {
      autoMergeUpdates: ["patch", "zero-minor", "minor"],
      majorGate: "ai-review",
      skipAiReview: true,
      ecosystems: { "github-actions": [], npm: ["eslint"] },
    },
    community: {
      autoMergeUpdates: [],
      nonMajorGate: "ai-review",
      majorGate: "ai-review",
      skipAiReview: false,
    },
  },
});

function createFakeCore() {
  const outputs = {};
  const infos = [];
  const summaries = [];
  let pending = {};
  const summary = {
    addHeading(text, level) {
      pending.heading = { text, level };
      return summary;
    },
    addTable(rows) {
      pending.table = rows;
      return summary;
    },
    async write() {
      summaries.push(pending);
      pending = {};
    },
  };
  return {
    outputs,
    infos,
    summaries,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: (message) => {
        infos.push(message);
      },
      summary,
    },
  };
}

function writePayload(pullRequest) {
  const file = path.join(makeTemporaryDirectory("dep-reconcile-"), "payload.json");
  fs.writeFileSync(file, JSON.stringify({ pullRequest }), "utf8");
  return file;
}

function makeDependabotCommit({ dep, from, to, sha = HEAD_SHA, verified = true }) {
  return {
    sha,
    author: { id: gate.DEPENDABOT_ID },
    committer: { id: gate.WEB_FLOW_ID },
    commit: {
      message: `Bump ${dep} from ${from} to ${to}\n\nBumps ${dep} from ${from} to ${to}.\n\n---\nupdated-dependencies:\n- dependency-name: ${dep}\n  dependency-version: ${to}\n  dependency-type: direct:development\n...`,
      verification: { verified, reason: verified ? "valid" : "unsigned" },
    },
  };
}

function makePr({
  dep = "eslint",
  from = "9.1.0",
  to = "9.2.0",
  ecosystem = "npm_and_yarn",
  overrides = {},
} = {}) {
  return {
    number: 101,
    node_id: "PR_dep_101",
    state: "open",
    draft: false,
    auto_merge: null,
    created_at: "2026-12-20T00:00:00Z",
    title: `chore(deps): bump ${dep} from ${from} to ${to}`,
    body: `Updates \`${dep}\` from ${from} to ${to}\n`,
    user: { id: gate.DEPENDABOT_ID, login: "dependabot[bot]" },
    head: {
      sha: HEAD_SHA,
      ref: `dependabot/${ecosystem}/${dep}-${to}`,
      repo: { full_name: "melodic-software/ci-workflows" },
    },
    base: {
      ref: "main",
      sha: BASE_SHA,
      repo: { full_name: "melodic-software/ci-workflows" },
    },
    labels: [],
    ...overrides,
  };
}

function makeGithub({ pr, commits, comments = [], actionsOverride, onGraphql }) {
  const graphqlCalls = [];
  const github = {
    graphqlCalls,
    async graphql(query, variables) {
      graphqlCalls.push({ query, variables });
      if (onGraphql) return onGraphql(query, variables);
      if (query.includes("enablePullRequestAutoMerge")) {
        return {
          enablePullRequestAutoMerge: {
            pullRequest: {
              id: pr.node_id,
              autoMergeRequest: { enabledAt: "2026-12-24T00:00:00Z" },
            },
          },
        };
      }
      if (query.includes("enqueuePullRequest")) {
        return { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } };
      }
      if (query.includes("mergePullRequest")) {
        return { mergePullRequest: { pullRequest: { id: pr.node_id, merged: true } } };
      }
      if (query.includes("dequeuePullRequest")) {
        return { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } };
      }
      if (query.includes("disablePullRequestAutoMerge")) {
        return { disablePullRequestAutoMerge: { pullRequest: { number: pr.number } } };
      }
      return {};
    },
    async paginate(fn, params) {
      return (await fn(params)).data;
    },
    rest: {
      pulls: {
        async get() {
          return { data: pr };
        },
        async listCommits() {
          return { data: commits };
        },
      },
      issues: {
        async listComments() {
          return { data: comments };
        },
      },
      repos: {
        async getContent({ path: filePath }) {
          if (filePath === "automation.json") {
            return {
              data: JSON.stringify({
                conventions: { standardsRepository: "melodic-software/standards" },
              }),
            };
          }
          const err = new Error("Not Found");
          err.status = 404;
          throw err;
        },
      },
      actions: actionsOverride ?? {
        async listWorkflowRuns() {
          return { data: [] };
        },
        async listWorkflowRunArtifacts() {
          return { data: [] };
        },
        async downloadArtifact() {
          return { data: null };
        },
      },
    },
  };
  return github;
}

test("resolveMergeRoute auto-detects Dependabot by immutable bot databaseId and honors overrides", () => {
  assert.equal(
    reconcile.resolveMergeRoute("auto", { author: { login: "dependabot", databaseId: 49699333 } }),
    "dependabot",
  );
  assert.equal(
    reconcile.resolveMergeRoute("auto", { author: { login: "dependabot", databaseId: 12345 } }),
    "agent",
  );
  assert.equal(
    reconcile.resolveMergeRoute("agent", { author: { login: "dependabot", databaseId: 49699333 } }),
    "agent",
  );
  assert.equal(
    reconcile.resolveMergeRoute("dependabot", { author: { login: "octocat", databaseId: 1 } }),
    "dependabot",
  );
});

test("fetchState emits merge-route output when core is provided", async () => {
  const payloadFile = path.join(makeTemporaryDirectory("fetch-route-"), "payload.json");
  const { core, outputs } = createFakeCore();
  await reconcile.fetchState({
    github: {
      async graphql() {
        return {
          repository: {
            pullRequest: {
              id: "PR_dep",
              state: "OPEN",
              author: { login: "dependabot", databaseId: 49699333 },
            },
          },
        };
      },
    },
    context: CONTEXT,
    core,
    env: {
      PR_NUMBER: "101",
      HEAD_SHA,
      PAYLOAD_FILE: payloadFile,
    },
  });
  assert.equal(outputs["merge-route"], "dependabot");
});

for (const step of ["readBasePolicy", "resolvePolicyInputs"]) {
  test(`reconcileDependabot refuses a ${step} failure without a reason`, async (t) => {
    const pr = makePr();
    const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "9.2.0" })];
    const github = makeGithub({ pr, commits });
    const { core, outputs } = createFakeCore();
    t.mock.method(gate, "readBasePolicy", async () =>
      step === "readBasePolicy" ? { failure: "" } : { text: V3_POLICY },
    );
    if (step === "resolvePolicyInputs") {
      t.mock.method(gate, step, () => ({ failure: "" }));
    }

    await dependabot.reconcileDependabot({
      github,
      context: CONTEXT,
      core,
      env: { PR_NUMBER: "101", HEAD_SHA, PIPELINE_OUTCOME: "dependabot", MERGE_ENABLED: "true" },
    });

    assert.equal(outputs["auto-merge-status"], "skipped");
    assert.equal(outputs["auto-merge-reason"], gate.failureReason(""));
    assert.deepEqual(github.graphqlCalls, []);
  });
}

test("reconcileDependabot arms auto-tier minor bump without requiring DEPENDABOT_REVIEW_ENABLED", async () => {
  const pr = makePr({ dep: "eslint", from: "9.1.0", to: "9.2.0" });
  const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "9.2.0" })];
  const github = makeGithub({ pr, commits });
  const { core, outputs } = createFakeCore();
  const payloadFile = writePayload({
    id: pr.node_id,
    isInMergeQueue: false,
    mergeQueue: null,
    mergeStateStatus: "BLOCKED",
    labels: { nodes: [] },
  });

  await dependabot.reconcileDependabot({
    github,
    context: CONTEXT,
    core,
    readStandards: () => ({ text: V3_POLICY }),
    env: {
      PR_NUMBER: "101",
      HEAD_SHA,
      BASE_REF: "main",
      PIPELINE_OUTCOME: "dependabot",
      MERGE_ENABLED: "true",
      DEPENDABOT_REVIEW_ENABLED: "",
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(outputs["auto-merge-status"], "armed");
  assert.equal(outputs["auto-merge-reason"], "");
  assert.equal(github.graphqlCalls.length, 1);
  assert.match(github.graphqlCalls[0].query, /enablePullRequestAutoMerge/u);
  assert.equal(github.graphqlCalls[0].variables.expectedHeadOid, HEAD_SHA);
});

test("reconcileDependabot enqueues clean auto-tier Dependabot PR when merge queue is configured", async () => {
  const pr = makePr({ dep: "eslint", from: "9.1.0", to: "9.2.0" });
  const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "9.2.0" })];
  const github = makeGithub({ pr, commits });
  const { core, outputs } = createFakeCore();
  const payloadFile = writePayload({
    id: pr.node_id,
    isInMergeQueue: false,
    mergeQueue: { id: "MQ_1" },
    mergeStateStatus: "CLEAN",
    labels: { nodes: [] },
  });

  await dependabot.reconcileDependabot({
    github,
    context: CONTEXT,
    core,
    readStandards: () => ({ text: V3_POLICY }),
    env: {
      PR_NUMBER: "101",
      HEAD_SHA,
      BASE_REF: "main",
      PIPELINE_OUTCOME: "dependabot",
      MERGE_ENABLED: "true",
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(outputs["auto-merge-status"], "enqueued");
  assert.match(github.graphqlCalls[0].query, /enqueuePullRequest/u);
});

test("reconcileDependabot succeeds when the pull request was queued in the meantime", async () => {
  const pr = makePr({ dep: "eslint", from: "9.1.0", to: "9.2.0" });
  const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "9.2.0" })];
  const github = makeGithub({
    pr,
    commits,
    onGraphql() {
      throw new Error("Pull request is already in the queue");
    },
  });
  const { core, outputs } = createFakeCore();
  const payloadFile = writePayload({
    id: pr.node_id,
    isInMergeQueue: false,
    mergeQueue: { id: "MQ_1" },
    mergeStateStatus: "CLEAN",
    labels: { nodes: [] },
  });

  await dependabot.reconcileDependabot({
    github,
    context: CONTEXT,
    core,
    readStandards: () => ({ text: V3_POLICY }),
    env: {
      PR_NUMBER: "101",
      HEAD_SHA,
      BASE_REF: "main",
      PIPELINE_OUTCOME: "dependabot",
      MERGE_ENABLED: "true",
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(outputs["auto-merge-status"], "enqueued");
  assert.match(github.graphqlCalls[0].query, /enqueuePullRequest/u);
});

test("reconcileDependabot blocks major update when DEPENDABOT_REVIEW_ENABLED is off and disarms stale auto-merge", async () => {
  const pr = makePr({
    dep: "eslint",
    from: "9.1.0",
    to: "10.0.0",
    overrides: { auto_merge: { enabled_by: { login: "bot" } } },
  });
  const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "10.0.0" })];
  const github = makeGithub({ pr, commits });
  const { core, outputs } = createFakeCore();
  const payloadFile = writePayload({
    id: pr.node_id,
    isInMergeQueue: false,
    mergeQueue: null,
    labels: { nodes: [] },
  });

  await dependabot.reconcileDependabot({
    github,
    context: CONTEXT,
    core,
    readStandards: () => ({ text: V3_POLICY }),
    env: {
      PR_NUMBER: "101",
      HEAD_SHA,
      BASE_REF: "main",
      PIPELINE_OUTCOME: "dependabot",
      MERGE_ENABLED: "true",
      DEPENDABOT_REVIEW_ENABLED: "false",
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(outputs["auto-merge-status"], "disarmed");
  assert.match(outputs["auto-merge-reason"], /DEPENDABOT_REVIEW_ENABLED is not enabled/u);
  assert.match(github.graphqlCalls[0].query, /disablePullRequestAutoMerge/u);
});

test("reconcileDependabot arms major update when DEPENDABOT_REVIEW_ENABLED is true and clean review artifact is proven", async () => {
  const pr = makePr({ dep: "eslint", from: "9.1.0", to: "10.0.0" });
  const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "10.0.0" })];
  const actionsOverride = reviewActions({
    repository: "melodic-software/ci-workflows",
    prNumber: 101,
    headSha: HEAD_SHA,
  });
  const github = makeGithub({ pr, commits, actionsOverride });
  const { core, outputs } = createFakeCore();
  const payloadFile = writePayload({
    id: pr.node_id,
    isInMergeQueue: false,
    mergeQueue: null,
    labels: { nodes: [] },
  });

  await dependabot.reconcileDependabot({
    github,
    context: CONTEXT,
    core,
    readStandards: () => ({ text: V3_POLICY }),
    env: {
      PR_NUMBER: "101",
      HEAD_SHA,
      BASE_REF: "main",
      PIPELINE_OUTCOME: "pass",
      MERGE_ENABLED: "true",
      DEPENDABOT_REVIEW_ENABLED: "true",
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(outputs["auto-merge-status"], "armed");
  assert.equal(outputs["auto-merge-reason"], "");
});

test("reconcileDependabot fails closed and dequeues/disarms on hold labels, unresolved threads, verify-hold, or non-allowlisted outcomes, while stale head skips without mutating", async () => {
  const cases = [
    {
      name: "human hold label needs-human",
      prOverrides: {
        labels: [{ name: "needs-human" }],
        auto_merge: { enabled_by: { login: "b" } },
      },
      gqlPr: { isInMergeQueue: true, labels: { nodes: [{ name: "needs-human" }] } },
      env: {},
      expectedStatus: "dequeued",
      expectedReason: /human-hold/u,
    },
    {
      name: "shared MERGE_HOLD_LABELS needs-owner-decision",
      prOverrides: {
        labels: [{ name: "needs-owner-decision" }],
        auto_merge: { enabled_by: { login: "b" } },
      },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [{ name: "needs-owner-decision" }] } },
      env: {},
      expectedStatus: "disarmed",
      expectedReason: /human-hold/u,
    },
    {
      name: "shared MERGE_HOLD_LABELS needs-session",
      prOverrides: { labels: [{ name: "needs-session" }] },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [{ name: "needs-session" }] } },
      env: {},
      expectedStatus: "skipped",
      expectedReason: /human-hold/u,
    },
    {
      name: "shared MERGE_HOLD_LABELS security: outside-actor",
      prOverrides: { labels: [{ name: "security: outside-actor" }] },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [{ name: "security: outside-actor" }] } },
      env: {},
      expectedStatus: "skipped",
      expectedReason: /human-hold/u,
    },
    {
      name: "shared MERGE_HOLD_LABELS wip",
      prOverrides: { labels: [{ name: "wip" }] },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [{ name: "wip" }] } },
      env: {},
      expectedStatus: "skipped",
      expectedReason: /human-hold/u,
    },
    {
      name: "truncated labels pageInfo fails closed",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: { isInMergeQueue: false, labels: { pageInfo: { hasNextPage: true }, nodes: [] } },
      env: {},
      expectedStatus: "disarmed",
      expectedReason: /human-hold/u,
    },
    {
      name: "unresolved review thread blocks and disarms",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: {
        isInMergeQueue: false,
        labels: { nodes: [] },
        reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: false }] },
      },
      env: {},
      expectedStatus: "disarmed",
      expectedReason: /unresolved review thread/u,
    },
    {
      name: "truncated reviewThreads pageInfo fails closed",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: {
        isInMergeQueue: false,
        labels: { nodes: [] },
        reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [{ isResolved: true }] },
      },
      env: {},
      expectedStatus: "disarmed",
      expectedReason: /unresolved review thread/u,
    },
    {
      name: "verify-hold",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [] } },
      env: { VERIFY_HOLD: "true" },
      expectedStatus: "disarmed",
      expectedReason: /verify-hold/u,
    },
    {
      name: "stale head SHA skips without disarming or dequeuing newer commit",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: { isInMergeQueue: true, labels: { nodes: [] } },
      env: { HEAD_SHA: "c".repeat(40) },
      expectedStatus: "skipped",
      expectedReason: /PR head moved/u,
      expectNoMutations: true,
    },
    {
      name: "pipeline outcome hold of a green review run",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [] } },
      env: { PIPELINE_OUTCOME: "hold", VERIFY_HOLD: "false" },
      expectedStatus: "disarmed",
      expectedReason: /pipeline-hold/u,
    },
    {
      name: "pipeline outcome fail",
      prOverrides: {},
      gqlPr: { isInMergeQueue: false, labels: { nodes: [] } },
      env: { PIPELINE_OUTCOME: "fail" },
      expectedStatus: "skipped",
      expectedReason: /pipeline-fail/u,
    },
    {
      name: "empty pipeline outcome fails closed",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: { isInMergeQueue: false, labels: { nodes: [] } },
      env: { PIPELINE_OUTCOME: "" },
      expectedStatus: "disarmed",
      expectedReason: /pipeline-unknown/u,
    },
    {
      name: "cancelled pipeline outcome fails closed",
      prOverrides: {},
      gqlPr: { isInMergeQueue: false, labels: { nodes: [] } },
      env: { PIPELINE_OUTCOME: "cancelled" },
      expectedStatus: "skipped",
      expectedReason: /pipeline-cancelled/u,
    },
    {
      name: "merge disabled skips without disarming",
      prOverrides: { auto_merge: { enabled_by: { login: "b" } } },
      gqlPr: { isInMergeQueue: true, labels: { nodes: [] } },
      env: { MERGE_ENABLED: "false" },
      expectedStatus: "skipped",
      expectedReason: /merge-disabled/u,
      expectNoMutations: true,
    },
  ];

  for (const scenario of cases) {
    const pr = makePr({ overrides: scenario.prOverrides });
    const commits = [makeDependabotCommit({ dep: "eslint", from: "9.1.0", to: "9.2.0" })];
    const github = makeGithub({ pr, commits });
    const { core, outputs } = createFakeCore();
    const payloadFile = writePayload(scenario.gqlPr);

    await dependabot.reconcileDependabot({
      github,
      context: CONTEXT,
      core,
      readStandards: () => ({ text: V3_POLICY }),
      env: {
        PR_NUMBER: "101",
        HEAD_SHA,
        BASE_REF: "main",
        PIPELINE_OUTCOME: "dependabot",
        MERGE_ENABLED: "true",
        PAYLOAD_FILE: payloadFile,
        ...scenario.env,
      },
    });

    assert.equal(outputs["auto-merge-status"], scenario.expectedStatus, scenario.name);
    assert.match(outputs["auto-merge-reason"], scenario.expectedReason, scenario.name);
    if (scenario.expectNoMutations) {
      assert.equal(github.graphqlCalls.length, 0, scenario.name);
    }
  }
});
