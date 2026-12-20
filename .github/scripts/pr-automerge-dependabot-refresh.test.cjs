"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { DEPENDABOT_ID, SOURCE_CONTROL_PATH } = require(
  path.join(__dirname, "../actions/automerge-dependabot/gate.cjs"),
);
const { runQueue } = require(
  path.join(__dirname, "../actions/automerge-dependabot/queue.cjs"),
);

const HEAD = "a".repeat(40);
const BRANCH = "dependabot/github_actions/actions/setup-dotnet-6.1.0";
const COMMIT_MESSAGE = `build: bump actions/setup-dotnet from 6.0.0 to 6.1.0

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

async function runStaleRefreshCase(behindBy) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "queue-refresh-"));
  const scPath = path.join(workspace, SOURCE_CONTROL_PATH);
  fs.mkdirSync(path.dirname(scPath), { recursive: true });
  fs.writeFileSync(
    scPath,
    "standards_repository: melodic-software/standards\n",
  );
  const branchUpdates = [];
  const github = {
    rest: {
      pulls: { list: Symbol("list"), listCommits: Symbol("listCommits") },
      checks: { listForRef: Symbol("listForRef") },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          assert.equal(basehead, `main...${HEAD}`);
          return { data: { behind_by: behindBy } };
        },
      },
    },
    paginate: async (route) => {
      if (route === github.rest.pulls.list) {
        return [
          {
            number: 7,
            node_id: "PR_7",
            user: { id: DEPENDABOT_ID },
            title: "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0",
            body: "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0",
            head: { sha: HEAD, ref: BRANCH },
            base: { ref: "main" },
            auto_merge: null,
          },
        ];
      }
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
        return [{ id: 3, status: "completed", conclusion: "failure" }];
      }
      throw new Error("unexpected read");
    },
  };
  const app = {
    rest: {
      pulls: {
        updateBranch: async (params) => {
          branchUpdates.push(params);
          return {};
        },
      },
    },
  };
  const counts = await runQueue({
    github,
    app,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { notice: () => {}, warning: () => {}, info: () => {} },
    readStandards: () => ({ text: POLICY }),
    env: {
      APP_SLUG: "melodic-release",
      GITHUB_WORKSPACE: workspace,
      PUBLISHER_ALLOWLIST: '["actions/*"]',
      PACKAGE_AUTO_MERGE: "true",
      REVIEW_ONLY_DEPENDENCIES: "[]",
    },
  });
  fs.rmSync(workspace, { recursive: true, force: true });
  return { counts, branchUpdates };
}

test("stale failed Dependabot PRs behind main are refreshed once, while up-to-date failed PRs are not", async () => {
  const refreshed = await runStaleRefreshCase(2);
  assert.deepEqual(refreshed.counts, { queued: 0, skipped: 1, failed: 0 });
  assert.equal(refreshed.branchUpdates.length, 1);
  assert.equal(refreshed.branchUpdates[0].pull_number, 7);
  assert.equal(refreshed.branchUpdates[0].expected_head_sha, HEAD);

  const upToDate = await runStaleRefreshCase(0);
  assert.deepEqual(upToDate.counts, { queued: 0, skipped: 1, failed: 0 });
  assert.equal(upToDate.branchUpdates.length, 0);
});
