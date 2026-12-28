"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { DEPENDABOT_ID, SOURCE_CONTROL_PATH } = require("./gate.cjs");
const queueModule = require("./queue.cjs");

const { runQueue } = queueModule;

const HEAD = "a".repeat(40);
const BRANCH = "dependabot/github_actions/actions/setup-dotnet-6.1.0";
const TITLE = "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0";
const BODY = "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0";
const COMMIT_MESSAGE = `${TITLE}

Bumps [actions/setup-dotnet](https://github.com/actions/setup-dotnet) from 6.0.0 to 6.1.0.

---
updated-dependencies:
- dependency-name: actions/setup-dotnet
  dependency-version: 6.1.0
  dependency-type: direct:production
  update-type: version-update:semver-minor
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const POLICY = JSON.stringify({
  autoMerge: {
    publishers: { "actions/*": { tier: "auto" } },
    ecosystems: ["github-actions"],
    reviewOnly: [],
  },
});

const MISSING_WORKFLOWS_ERROR =
  "Pull request refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission";

function makePull(number = 7, overrides = {}) {
  return {
    number,
    node_id: `PR_${number}`,
    user: { id: DEPENDABOT_ID },
    title: TITLE,
    body: BODY,
    head: { sha: HEAD, ref: BRANCH },
    auto_merge: null,
    ...overrides,
  };
}

function repositoryState(mergeQueue = null, autoMergeAllowed = true) {
  return {
    repository: { autoMergeAllowed, pullRequest: { isInMergeQueue: false, mergeQueue } },
  };
}

async function runCapabilityScenario({
  pulls = [makePull(7)],
  queueState = repositoryState(),
  appErrors = {},
  listPulls = async () => pulls,
  env = {},
  appSlug = "custom-merge-bot",
} = {}) {
  const workspace = makeTemporaryDirectory("queue-cap-");
  const scPath = path.join(workspace, SOURCE_CONTROL_PATH);
  fs.mkdirSync(path.dirname(scPath), { recursive: true });
  fs.writeFileSync(scPath, "standards_repository: melodic-software/standards\n");

  const appCalls = [];
  const warnings = [];
  const failures = [];
  const notices = [];

  const github = {
    rest: {
      pulls: { list: Symbol("list"), listCommits: Symbol("listCommits") },
      checks: { listForRef: Symbol("listForRef") },
    },
    paginate: async (route) => {
      if (route === github.rest.pulls.list) return listPulls();
      if (route === github.rest.pulls.listCommits) {
        return [
          {
            sha: HEAD,
            author: { id: DEPENDABOT_ID },
            committer: { id: 19864447 },
            commit: {
              message: COMMIT_MESSAGE,
              verification: { verified: true, reason: "valid" },
            },
          },
        ];
      }
      if (route === github.rest.checks.listForRef) {
        return [{ id: 2, status: "completed", conclusion: "success" }];
      }
      throw new Error("unexpected read");
    },
    graphql: async () => queueState,
  };

  const app = {
    graphql: async (query, variables) => {
      const match =
        /(enablePullRequestAutoMerge|enqueuePullRequest|mergePullRequest|disablePullRequestAutoMerge)/u.exec(
          query,
        );
      assert.ok(match, `unexpected mutation query: ${query}`);
      const mutation = match[1];
      appCalls.push({ mutation, variables, query });
      const errMsg = appErrors[`${variables.id}:${mutation}`];
      if (errMsg) throw new Error(errMsg);
      return {};
    },
  };

  const core = {
    info() {},
    notice: (msg) => notices.push(msg),
    warning: (msg) => warnings.push(msg),
    setFailed: (msg) => failures.push(msg),
  };

  const counts = await runQueue({
    github,
    app,
    context: { repo: { owner: "example", repo: "personal-repo" } },
    core,
    readStandards: () => ({ text: POLICY }),
    env: {
      APP_SLUG: appSlug,
      GITHUB_WORKSPACE: workspace,
      PUBLISHER_ALLOWLIST: '["actions/*"]',
      PACKAGE_AUTO_MERGE: "true",
      REVIEW_ONLY_DEPENDENCIES: "[]",
      ...env,
    },
  });
  const mutations = appCalls.map((call) => call.mutation);
  return { counts, appCalls, mutations, warnings, failures, notices };
}

test("resolveMergeStrategy selects merge-queue, auto-merge, or direct-squash from repository capabilities", () => {
  assert.equal(typeof queueModule.resolveMergeStrategy, "function");
  assert.deepEqual(queueModule.MERGE_STRATEGIES, {
    MERGE_QUEUE: "merge-queue",
    AUTO_MERGE: "auto-merge",
    DIRECT_SQUASH: "direct-squash",
  });

  assert.equal(queueModule.resolveMergeStrategy(repositoryState({ id: "MQ_1" })), "merge-queue");
  assert.equal(
    queueModule.resolveMergeStrategy({
      repository: {
        pullRequest: { isInMergeQueue: false },
      },
    }),
    "merge-queue",
  );
  assert.equal(queueModule.resolveMergeStrategy(repositoryState()), "auto-merge");
  assert.equal(queueModule.resolveMergeStrategy(repositoryState(null, false)), "direct-squash");
});

test("a pull list rejected without an error still fails the queue job", async () => {
  const { failures, mutations } = await runCapabilityScenario({
    listPulls: () => Promise.reject(null),
  });
  assert.deepEqual(failures, ["Could not list open pull requests: unknown error"]);
  assert.deepEqual(mutations, []);
});

test("a missing workspace names the missing setting and leaves the pull request alone", async () => {
  const { notices, mutations } = await runCapabilityScenario({
    env: { GITHUB_WORKSPACE: undefined },
  });
  assert.match(notices[0], /GITHUB_WORKSPACE/u);
  assert.deepEqual(mutations, []);
});

test("a missing app token stops the queue before creating a writer", async () => {
  await assert.rejects(
    queueModule.runQueueWithBudget({ env: {}, getOctokit: assert.fail }),
    /APP_TOKEN/u,
  );
});

test("uses squash auto-merge when mergeQueue is null and autoMergeAllowed is true", async () => {
  const { counts, appCalls, mutations, warnings } = await runCapabilityScenario();
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(mutations, ["enablePullRequestAutoMerge"]);
  assert.match(appCalls[0].query, /mergeMethod:\s*SQUASH/u);
  assert.deepEqual(appCalls[0].variables, { id: "PR_7", head: HEAD });
});

test("falls back to direct squash mergePullRequest when auto-merge arm fails on a mergeable PR without mergeQueue", async () => {
  const { counts, appCalls, mutations, warnings } = await runCapabilityScenario({
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": "Pull request is in clean status",
    },
  });
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(mutations, ["enablePullRequestAutoMerge", "mergePullRequest"]);
  assert.match(appCalls[1].query, /mergeMethod:\s*SQUASH/u);
  assert.deepEqual(appCalls[1].variables, { id: "PR_7", head: HEAD });
});

test("surfaces the original auto-merge error when both enablePullRequestAutoMerge and direct-squash fallback fail", async () => {
  const { counts, mutations, warnings, failures } = await runCapabilityScenario({
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": "Required status check is pending",
      "PR_7:mergePullRequest": "Base branch policy prohibits merge",
    },
  });
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 1 });
  assert.deepEqual(mutations, ["enablePullRequestAutoMerge", "mergePullRequest"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Required status check is pending/u);
  assert.equal(failures.length, 1);
});

test("uses direct-squash immediately when mergeQueue is null and autoMergeAllowed is false", async () => {
  const { counts, appCalls, mutations, warnings } = await runCapabilityScenario({
    queueState: repositoryState(null, false),
  });
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(mutations, ["mergePullRequest"]);
  assert.match(appCalls[0].query, /mergeMethod:\s*SQUASH/u);
  assert.deepEqual(appCalls[0].variables, { id: "PR_7", head: HEAD });
});

test("replaces another actor's arm and squash-merges already-app-armed PRs when mergeQueue is null", async () => {
  const foreignArmed = await runCapabilityScenario({
    pulls: [
      makePull(7, {
        auto_merge: { enabled_by: { login: "github-actions[bot]" } },
      }),
    ],
  });
  assert.deepEqual(foreignArmed.counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(foreignArmed.mutations, [
    "disablePullRequestAutoMerge",
    "enablePullRequestAutoMerge",
  ]);

  const appArmed = await runCapabilityScenario({
    pulls: [
      makePull(7, {
        auto_merge: { enabled_by: { login: "custom-merge-bot[bot]" } },
      }),
    ],
  });
  assert.deepEqual(appArmed.counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(appArmed.mutations, ["mergePullRequest"]);
});

test("missing workflows warning uses appSlug or falls back to 'merge app' with no hardcoded melodic-release", async () => {
  const customSlugRun = await runCapabilityScenario({
    appSlug: "my-org-release-bot",
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": MISSING_WORKFLOWS_ERROR,
    },
  });
  assert.deepEqual(customSlugRun.counts, { queued: 0, skipped: 0, failed: 1 });
  assert.deepEqual(customSlugRun.mutations, ["enablePullRequestAutoMerge"]);
  assert.match(
    customSlugRun.warnings[0],
    /^my-org-release-bot lacks workflows: write, so #7 was not queued/u,
  );
  assert.doesNotMatch(customSlugRun.warnings[0], /melodic-release/u);

  const emptySlugRun = await runCapabilityScenario({
    appSlug: "",
    queueState: repositoryState({ id: "MQ_1" }),
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": MISSING_WORKFLOWS_ERROR,
    },
  });
  assert.deepEqual(emptySlugRun.counts, { queued: 0, skipped: 0, failed: 1 });
  assert.match(
    emptySlugRun.warnings[0],
    /^merge app lacks workflows: write, so #7 was not queued/u,
  );
  assert.doesNotMatch(emptySlugRun.warnings[0], /melodic-release/u);
});
