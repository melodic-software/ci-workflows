const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const SAME_REPO = { full_name: "acme/demo", id: 10 };
const FORK_REPO = { full_name: "visitor/demo", id: 99 };

async function sameRepoOutput(t, { apiHead = SAME_REPO, payload, env = {} }) {
  const prOps = await import(
    pathToFileURL(path.join(__dirname, "automation-pr-review-ops.mjs")).href
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "same-repo-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outputs = {};
  await prOps.fetchPrMetadataAndThreads({
    github: {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              user: { login: "octo" },
              body: "PR body",
              commits: 1,
              base: {
                ref: "main",
                repo: { ...SAME_REPO, default_branch: "main" },
              },
              head: { ref: "feat/x", repo: apiHead },
            },
          }),
        },
      },
      graphql: async (query) =>
        query.includes("closingIssuesReferences")
          ? {
              repository: {
                pullRequest: {
                  closingIssuesReferences: { totalCount: 0, nodes: [] },
                },
              },
            }
          : { repository: { pullRequest: { reviewThreads: { nodes: [] } } } },
    },
    context: { repo: { owner: "acme", repo: "demo" }, payload },
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: () => {},
      warning: () => {},
    },
    env: {
      PR_NUMBER: "7",
      HEAD_SHA: "a".repeat(40),
      RUN_ATTEMPT: "1",
      GITHUB_REPOSITORY_ID: "10",
      STANDARDS_DIR,
      META_FILE: path.join(tmpDir, "meta.json"),
      THREADS_FILE: path.join(tmpDir, "threads.json"),
      ...env,
    },
  });
  return outputs["is-same-repo"];
}

const eventFor = (headRepo) => ({
  pull_request: { base: { ref: "main" }, head: { repo: headRepo } },
});

test("is-same-repo is true when the event and the API both name this repository", async (t) => {
  assert.equal(
    await sameRepoOutput(t, { payload: eventFor(SAME_REPO) }),
    "true",
  );
});

test("is-same-repo is false when the event's head repository is a fork", async (t) => {
  assert.equal(
    await sameRepoOutput(t, {
      payload: eventFor({ full_name: FORK_REPO.full_name, id: SAME_REPO.id }),
    }),
    "false",
  );
});

test("is-same-repo is false when the event's head repository id differs", async (t) => {
  assert.equal(
    await sameRepoOutput(t, {
      payload: eventFor({ full_name: SAME_REPO.full_name, id: FORK_REPO.id }),
    }),
    "false",
  );
});

test("is-same-repo judges a run with no pull request event by the API alone", async (t) => {
  const staleForkEnv = {
    EVENT_HAS_PR: "true",
    EVENT_HEAD_REPO_FULL_NAME: FORK_REPO.full_name,
    EVENT_HEAD_REPO_ID: String(FORK_REPO.id),
  };
  assert.equal(
    await sameRepoOutput(t, { payload: {}, env: staleForkEnv }),
    "true",
  );
  assert.equal(
    await sameRepoOutput(t, { apiHead: FORK_REPO, payload: {} }),
    "false",
  );
});
