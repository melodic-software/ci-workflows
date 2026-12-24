"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  BOT,
  HEAD_SHA,
  SOURCE_SHA,
  commit,
  fixture,
  git,
  spawnScript,
  syncMessage,
  write,
} = require("../../scripts/check-managed-files-fixtures.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const { SYNC_BOT_EMAIL, recordedSource } = require("./sync-commits.cjs");
const { checkoutSyncSource } = require("./sync-source.cjs");

const MERGED_HEAD = "1111111111111111111111111111111111111111";

const moveStandards = (standards) => write(standards, "src/config.txt", "config v3\n");

function mergeSync(fx) {
  git(
    fx.target,
    "commit",
    "--quiet",
    "--allow-empty",
    `--author=${BOT} <${SYNC_BOT_EMAIL}>`,
    "--message=chore: sync standards components (#6)",
  );
  return git(fx.target, "rev-parse", "HEAD");
}

async function run(fx, { source, applied, mergedBy = BOT, listError }) {
  const mergeCommit = applied && mergeSync(fx);
  const requests = [];
  const core = {
    failed: undefined,
    info() {},
    warning() {},
    setFailed(message) {
      this.failed = message;
    },
  };
  const ready = await checkoutSyncSource({
    github: {
      rest: {
        pulls: { listCommits: "pulls.listCommits" },
        repos: {
          listPullRequestsAssociatedWithCommit: async ({ commit_sha }) => {
            requests.push(commit_sha);
            return {
              data: [
                {
                  number: 6,
                  merged_at: "2026-01-01T00:00:00Z",
                  merge_commit_sha: mergeCommit,
                  user: { login: mergedBy },
                  head: { sha: MERGED_HEAD },
                },
              ],
            };
          },
        },
      },
      paginate: async () => {
        if (listError) throw listError;
        return [commit(MERGED_HEAD, { message: syncMessage(applied) })];
      },
    },
    core,
    owner: "melodic-software",
    repo: "target",
    source,
    baseRef: mergeCommit || fx.base,
    workspace: fx.target,
    standardsRoot: fx.standards,
  });
  return { ready, failed: core.failed, requests, mergeCommit };
}

function assertRefused({ ready, failed }, fx, fragment) {
  assert.equal(ready, false);
  assert.ok(failed.includes(fragment), failed);
  assert.match(failed, /Fix: run Maintenance Sync Standards/u);
  assert.match(failed, /Not a fix: /u);
  assert.equal(git(fx.standards, "rev-parse", "HEAD"), fx.sha);
}

test("standards main itself needs no look at the last merged sync", async () => {
  const fx = fixture();
  const result = await run(fx, { source: fx.sha, applied: fx.sha });
  assert.equal(result.ready, true, result.failed);
  assert.deepEqual(result.requests, []);
});

test("an older commit of standards main is checked out when the last merged sync is not newer", async () => {
  const fx = fixture({ mutateStandards: moveStandards });
  const source = git(fx.standards, "rev-parse", "HEAD~1");
  const result = await run(fx, { source, applied: source });
  assert.equal(result.ready, true, result.failed);
  assert.deepEqual(result.requests, [result.mergeCommit]);
  assert.equal(git(fx.standards, "rev-parse", "HEAD"), source);
});

test("a hand-edited managed file fails also after standards main moved on", async () => {
  const fx = fixture({
    mutateStandards: moveStandards,
    mutateHead: (target) => write(target, "managed/config.txt", "config v2 tampered\n"),
  });
  const source = git(fx.standards, "rev-parse", "HEAD~1");
  assert.equal((await run(fx, { source })).ready, true);
  const result = spawnScript(fx, "verify-sync.sh");
  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(`managed/config.txt: differs from apply at ${source}`),
    result.stderr,
  );
});

test("a commit that is not on standards main is refused", async () => {
  const fx = fixture();
  git(fx.standards, "checkout", "--quiet", "-b", "unmerged");
  git(fx.standards, "commit", "--quiet", "--allow-empty", "--message", "unmerged");
  const source = git(fx.standards, "rev-parse", "HEAD");
  git(fx.standards, "checkout", "--quiet", "main");
  for (const foreign of [source, SOURCE_SHA]) {
    assertRefused(
      await run(fx, { source: foreign }),
      fx,
      `standards commit ${foreign} is not on standards main`,
    );
  }
});

test("a rollback to a commit older than the last merged sync is refused", async () => {
  const fx = fixture({ mutateStandards: moveStandards });
  const source = git(fx.standards, "rev-parse", "HEAD~1");
  assertRefused(
    await run(fx, { source, applied: fx.sha }),
    fx,
    `standards commit ${source} is older than ${fx.sha}`,
  );
});

test("a mailmap in the target does not hide the last merged sync", async () => {
  const fx = fixture({
    mutateStandards: moveStandards,
    mutateBase: (target) =>
      write(target, ".mailmap", `Sync <sync@example.invalid> <${SYNC_BOT_EMAIL}>\n`),
  });
  const source = git(fx.standards, "rev-parse", "HEAD~1");
  assertRefused(
    await run(fx, { source, applied: fx.sha }),
    fx,
    `standards commit ${source} is older than ${fx.sha}`,
  );
});

test("an unreadable commit list of the last merged sync PR asks for a re-run, not a rebuild", async () => {
  const fx = fixture({ mutateStandards: moveStandards });
  const source = git(fx.standards, "rev-parse", "HEAD~1");
  const { ready, failed } = await run(fx, {
    source,
    applied: source,
    listError: new Error("Bad gateway"),
  });
  assert.equal(ready, false);
  assert.match(failed, /could not list the PR's commits: Bad gateway/u);
  assert.match(failed, /Fix: re-run this job\.$/u);
  assert.doesNotMatch(failed, /Maintenance Sync Standards/u);
});

test("a last sync commit that no merged sync PR of the App explains is refused", async () => {
  const fx = fixture({ mutateStandards: moveStandards });
  const source = git(fx.standards, "rev-parse", "HEAD~1");
  assertRefused(
    await run(fx, { source, applied: source, mergedBy: "some-contributor" }),
    fx,
    "belongs to no merged sync PR",
  );
});

test("the sync workflow writes the commit message that the guard reads", () => {
  const workflow = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../../workflows/sync-standards.yml"), "utf8"),
  );
  const publish = workflow.jobs.sync.steps.find((step) => step.id === "cpr");
  const message = publish.with["commit-message"].replace(/\$\{\{[^}]*\}\}/u, SOURCE_SHA);
  assert.equal(recordedSource(commit(HEAD_SHA, { message })), SOURCE_SHA);
});
