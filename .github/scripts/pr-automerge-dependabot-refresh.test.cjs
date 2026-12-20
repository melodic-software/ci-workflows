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
const BASE = "b".repeat(40);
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

async function runStaleRefreshCase({ behindBy, existingComments = [] }) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "queue-refresh-"));
  const scPath = path.join(workspace, SOURCE_CONTROL_PATH);
  fs.mkdirSync(path.dirname(scPath), { recursive: true });
  fs.writeFileSync(
    scPath,
    "standards_repository: melodic-software/standards\n",
  );
  const commentsPosted = [];
  const github = {
    rest: {
      pulls: { list: Symbol("list"), listCommits: Symbol("listCommits") },
      checks: { listForRef: Symbol("listForRef") },
      issues: { listComments: Symbol("listComments") },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          assert.equal(basehead, `main...${HEAD}`);
          return { data: { behind_by: behindBy, base_commit: { sha: BASE } } };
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
      if (route === github.rest.issues.listComments) {
        return existingComments;
      }
      throw new Error("unexpected read");
    },
  };
  const app = {
    rest: {
      issues: {
        createComment: async (params) => {
          commentsPosted.push(params);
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
  return { counts, commentsPosted };
}

test("stale failed Dependabot PRs request a Dependabot-native rebase once per (head, base) pair", async () => {
  const refreshed = await runStaleRefreshCase({ behindBy: 2 });
  assert.deepEqual(refreshed.counts, { queued: 0, skipped: 1, failed: 0 });
  assert.equal(refreshed.commentsPosted.length, 1);
  assert.equal(refreshed.commentsPosted[0].issue_number, 7);
  assert.match(refreshed.commentsPosted[0].body, /^@dependabot rebase/u);
  assert.match(
    refreshed.commentsPosted[0].body,
    new RegExp(`head=${HEAD} base=${BASE}`, "u"),
  );

  const deduped = await runStaleRefreshCase({
    behindBy: 2,
    existingComments: [{ body: refreshed.commentsPosted[0].body }],
  });
  assert.deepEqual(deduped.counts, { queued: 0, skipped: 1, failed: 0 });
  assert.equal(deduped.commentsPosted.length, 0);

  const upToDate = await runStaleRefreshCase({ behindBy: 0 });
  assert.deepEqual(upToDate.counts, { queued: 0, skipped: 1, failed: 0 });
  assert.equal(upToDate.commentsPosted.length, 0);
});
