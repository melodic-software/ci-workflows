"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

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

async function runCapabilityScenario({
  pulls = [makePull(7)],
  queueState,
  appErrors = {},
  appSlug = "custom-merge-bot",
} = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "queue-cap-"));
  const scPath = path.join(workspace, SOURCE_CONTROL_PATH);
  fs.mkdirSync(path.dirname(scPath), { recursive: true });
  fs.writeFileSync(
    scPath,
    "standards_repository: melodic-software/standards\n",
  );

  const appCalls = [];
  const warnings = [];
  const infos = [];
  const notices = [];
  const failures = [];

  const github = {
    rest: {
      pulls: { list: Symbol("list"), listCommits: Symbol("listCommits") },
      checks: { listForRef: Symbol("listForRef") },
    },
    paginate: async (route) => {
      if (route === github.rest.pulls.list) return pulls;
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
    info: (msg) => infos.push(msg),
    notice: (msg) => notices.push(msg),
    warning: (msg) => warnings.push(msg),
    setFailed: (msg) => failures.push(msg),
  };

  try {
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
      },
    });
    return { counts, appCalls, warnings, infos, notices, failures };
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

test("resolveMergeStrategy selects merge-queue, auto-merge, or direct-squash from repository capabilities", () => {
  assert.equal(typeof queueModule.resolveMergeStrategy, "function");
  assert.deepEqual(queueModule.MERGE_STRATEGIES, {
    MERGE_QUEUE: "merge-queue",
    AUTO_MERGE: "auto-merge",
    DIRECT_SQUASH: "direct-squash",
  });

  assert.equal(
    queueModule.resolveMergeStrategy({
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: { id: "MQ_1" } },
      },
    }),
    "merge-queue",
  );
  assert.equal(
    queueModule.resolveMergeStrategy({
      repository: {
        pullRequest: { isInMergeQueue: false },
      },
    }),
    "merge-queue",
  );
  assert.equal(
    queueModule.resolveMergeStrategy({
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    }),
    "auto-merge",
  );
  assert.equal(
    queueModule.resolveMergeStrategy({
      repository: {
        autoMergeAllowed: false,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    }),
    "direct-squash",
  );
});

test("uses squash auto-merge when mergeQueue is null and autoMergeAllowed is true", async () => {
  const { counts, appCalls, warnings } = await runCapabilityScenario({
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
  });
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    appCalls.map((call) => call.mutation),
    ["enablePullRequestAutoMerge"],
  );
  assert.match(appCalls[0].query, /mergeMethod:\s*SQUASH/u);
  assert.deepEqual(appCalls[0].variables, { id: "PR_7", head: HEAD });
});

test("falls back to direct squash mergePullRequest when auto-merge arm fails on a mergeable PR without mergeQueue", async () => {
  const { counts, appCalls, warnings } = await runCapabilityScenario({
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": "Pull request is in clean status",
    },
  });
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    appCalls.map((call) => call.mutation),
    ["enablePullRequestAutoMerge", "mergePullRequest"],
  );
  assert.match(appCalls[1].query, /mergeMethod:\s*SQUASH/u);
  assert.deepEqual(appCalls[1].variables, { id: "PR_7", head: HEAD });
});

test("surfaces the original auto-merge error when both enablePullRequestAutoMerge and direct-squash fallback fail", async () => {
  const { counts, appCalls, warnings, failures } = await runCapabilityScenario({
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": "Required status check is pending",
      "PR_7:mergePullRequest": "Base branch policy prohibits merge",
    },
  });
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 1 });
  assert.deepEqual(
    appCalls.map((call) => call.mutation),
    ["enablePullRequestAutoMerge", "mergePullRequest"],
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Required status check is pending/u);
  assert.equal(failures.length, 1);
});

test("uses direct-squash immediately when mergeQueue is null and autoMergeAllowed is false", async () => {
  const { counts, appCalls, warnings } = await runCapabilityScenario({
    queueState: {
      repository: {
        autoMergeAllowed: false,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
  });
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    appCalls.map((call) => call.mutation),
    ["mergePullRequest"],
  );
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
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
  });
  assert.deepEqual(foreignArmed.counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(
    foreignArmed.appCalls.map((call) => call.mutation),
    ["disablePullRequestAutoMerge", "enablePullRequestAutoMerge"],
  );

  const appArmed = await runCapabilityScenario({
    pulls: [
      makePull(7, {
        auto_merge: { enabled_by: { login: "custom-merge-bot[bot]" } },
      }),
    ],
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
  });
  assert.deepEqual(appArmed.counts, { queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(
    appArmed.appCalls.map((call) => call.mutation),
    ["mergePullRequest"],
  );
});

test("missing workflows warning uses appSlug or falls back to 'merge app' with no hardcoded melodic-release", async () => {
  const customSlugRun = await runCapabilityScenario({
    appSlug: "my-org-release-bot",
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: null },
      },
    },
    appErrors: {
      "PR_7:enablePullRequestAutoMerge": MISSING_WORKFLOWS_ERROR,
    },
  });
  assert.deepEqual(customSlugRun.counts, { queued: 0, skipped: 0, failed: 1 });
  assert.deepEqual(
    customSlugRun.appCalls.map((call) => call.mutation),
    ["enablePullRequestAutoMerge"],
  );
  assert.match(
    customSlugRun.warnings[0],
    /^my-org-release-bot lacks workflows: write, so #7 was not queued/u,
  );
  assert.doesNotMatch(customSlugRun.warnings[0], /melodic-release/u);

  const emptySlugRun = await runCapabilityScenario({
    appSlug: "",
    queueState: {
      repository: {
        autoMergeAllowed: true,
        pullRequest: { isInMergeQueue: false, mergeQueue: { id: "MQ_1" } },
      },
    },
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
