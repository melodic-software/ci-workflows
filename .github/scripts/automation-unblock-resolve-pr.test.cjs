const assert = require("node:assert/strict");
const { test } = require("node:test");

const SHA_PR = "d3202abc6420ba73a1ab8563c95bb9ac557ad5e1";
const SHA_MAIN = "1d0b5289d3b198fe876a15107533e5aff42dad91";
const REPO = { owner: "melodic-software", repo: "standards" };
const REPO_FULL_NAME = "melodic-software/standards";
const REPO_ID = "1276312837";
const REVIEW_WORKFLOW_PATH = ".github/workflows/on-pull-request-review.yml";

async function loadOps() {
  return await import("./automation-unblock-resolve-pr.mjs");
}

function makeCore() {
  const outputs = {};
  const notices = [];
  return {
    outputs,
    notices,
    notice: (message) => notices.push(message),
    setOutput(key, value) {
      outputs[key] = value;
    },
  };
}

function sameRepoEnv(overrides = {}) {
  return {
    INPUT_PR_NUMBER: "",
    WORKFLOW_RUN_CONCLUSION: "failure",
    WORKFLOW_RUN_HEAD_REPO_ID: REPO_ID,
    WORKFLOW_RUN_HEAD_REPO_FULL_NAME: REPO_FULL_NAME,
    WORKFLOW_RUN_PATH: REVIEW_WORKFLOW_PATH,
    WORKFLOW_RUN_EVENT: "workflow_run",
    WORKFLOW_RUN_HEAD_BRANCH: "main",
    REPO_ID,
    DEFAULT_BRANCH: "main",
    ...overrides,
  };
}

test("resolveUnblockPrNumber returns explicit pr-number input without calling GitHub API", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const github = {
    rest: {
      pulls: {
        list: async () => {
          throw new Error("should not call pulls.list");
        },
      },
    },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core,
    env: { INPUT_PR_NUMBER: "1634", FAILED_HEAD_SHA: SHA_PR },
  });
  assert.deepEqual(res, { prNumber: "1634", headSha: SHA_PR, source: "input" });
  assert.equal(core.outputs["pr-number"], "1634");
  assert.equal(core.outputs["head-sha"], SHA_PR);
});

test("resolveUnblockPrNumber resolves PR from workflow_run display_title SHA across paginated open PRs", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const paginateCalls = [];
  const github = {
    paginate: async (method, params) => {
      paginateCalls.push({ method, params });
      return [
        {
          number: 1805,
          state: "open",
          draft: false,
          base: { ref: "main" },
          head: { sha: SHA_MAIN, repo: { full_name: REPO_FULL_NAME } },
        },
        {
          number: 1806,
          state: "open",
          draft: false,
          base: { ref: "main" },
          head: { sha: SHA_PR, repo: { full_name: REPO_FULL_NAME } },
        },
      ];
    },
    rest: { pulls: { list: () => {} } },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: {
      repo: REPO,
      payload: {
        repository: { id: Number(REPO_ID), default_branch: "main" },
        workflow_run: {
          conclusion: "failure",
          display_title: `PR review ${SHA_PR}`,
          head_branch: "main",
          head_sha: SHA_MAIN,
          path: REVIEW_WORKFLOW_PATH,
          event: "workflow_run",
          head_repository: { id: Number(REPO_ID), full_name: REPO_FULL_NAME },
          pull_requests: [],
        },
      },
    },
    core,
    env: sameRepoEnv({
      FAILED_HEAD_SHA: SHA_MAIN,
      WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
    }),
  });
  assert.deepEqual(res, { prNumber: "1806", headSha: SHA_PR, source: "display-title-sha" });
  assert.equal(core.outputs["pr-number"], "1806");
  assert.equal(core.outputs["head-sha"], SHA_PR);
  assert.equal(paginateCalls.length, 1);
  assert.equal(paginateCalls[0].params.head, undefined);
});

test("resolveUnblockPrNumber rejects fork workflow_run even when display_title names a same-repo PR", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const github = {
    rest: {
      pulls: {
        get: async () => {
          throw new Error("must not query pulls.get for a fork workflow_run");
        },
        list: async () => {
          throw new Error("must not query pulls.list for a fork workflow_run");
        },
      },
    },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core,
    env: sameRepoEnv({
      WORKFLOW_RUN_HEAD_REPO_ID: "9999999",
      WORKFLOW_RUN_HEAD_REPO_FULL_NAME: "attacker/standards",
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
    }),
  });
  assert.deepEqual(res, { prNumber: "", headSha: "", source: "none" });
  assert.equal(core.outputs["pr-number"], "");
});

test("resolveUnblockPrNumber rejects title-derived targets from non-review workflows or non-default branches", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core1 = makeCore();
  const resWrongWorkflow = await resolveUnblockPrNumber({
    github: {
      rest: {
        pulls: {
          get: async () => {
            throw new Error("must not trust title from another workflow");
          },
          list: async () => ({ data: [] }),
        },
      },
    },
    context: { repo: REPO, payload: {} },
    core: core1,
    env: sameRepoEnv({
      WORKFLOW_RUN_PATH: ".github/workflows/pr-require-checks.yml",
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
    }),
  });
  assert.equal(resWrongWorkflow.prNumber, "");

  const core2 = makeCore();
  const resWrongBranch = await resolveUnblockPrNumber({
    github: {
      rest: {
        pulls: {
          list: async () => {
            throw new Error("must not trust SHA title from non-default branch");
          },
        },
      },
    },
    context: { repo: REPO, payload: {} },
    core: core2,
    env: sameRepoEnv({
      WORKFLOW_RUN_HEAD_BRANCH: "feat/not-main",
      WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
      FAILED_HEAD_SHA: "",
    }),
  });
  assert.equal(resWrongBranch.prNumber, "");
});

test("resolveUnblockPrNumber ignores non-failure runs, drafts, and fork PRs", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core1 = makeCore();
  const resSuccess = await resolveUnblockPrNumber({
    github: { rest: { pulls: { list: async () => ({ data: [] }) } } },
    context: { repo: REPO, payload: {} },
    core: core1,
    env: sameRepoEnv({
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_CONCLUSION: "success",
    }),
  });
  assert.equal(resSuccess.prNumber, "");
  assert.equal(core1.outputs["pr-number"], "");

  const core2 = makeCore();
  const resFork = await resolveUnblockPrNumber({
    github: {
      rest: {
        pulls: {
          list: async () => ({
            data: [
              {
                number: 99,
                state: "open",
                draft: false,
                base: { ref: "main" },
                head: { sha: SHA_PR, repo: { full_name: "fork-user/standards" } },
              },
              {
                number: 100,
                state: "open",
                draft: true,
                base: { ref: "main" },
                head: { sha: SHA_PR, repo: { full_name: REPO_FULL_NAME } },
              },
            ],
          }),
        },
      },
    },
    context: { repo: REPO, payload: {} },
    core: core2,
    env: sameRepoEnv({
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
    }),
  });
  assert.equal(resFork.prNumber, "");
  assert.equal(core2.outputs["pr-number"], "");
});

test("resolveUnblockPrNumber resolves PR number from display_title when pull_request head matches and rejects cross-PR spoofing", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core1 = makeCore();
  const github = {
    rest: {
      pulls: {
        get: async ({ pull_number }) => ({
          data: {
            number: pull_number,
            state: "open",
            draft: false,
            base: { ref: "main" },
            head: {
              ref: "feat/pr-1811",
              sha: SHA_PR,
              repo: { full_name: REPO_FULL_NAME },
            },
          },
        }),
      },
    },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core: core1,
    env: sameRepoEnv({
      WORKFLOW_RUN_EVENT: "pull_request",
      WORKFLOW_RUN_HEAD_BRANCH: "feat/pr-1811",
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
    }),
  });
  assert.deepEqual(res, { prNumber: "1811", headSha: SHA_PR, source: "display-title-pr" });
  assert.equal(core1.outputs["pr-number"], "1811");
  assert.equal(core1.outputs["head-sha"], SHA_PR);

  const core2 = makeCore();
  const spoofed = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core: core2,
    env: sameRepoEnv({
      WORKFLOW_RUN_EVENT: "pull_request",
      WORKFLOW_RUN_HEAD_BRANCH: "feat/other-pr",
      FAILED_HEAD_SHA: SHA_MAIN,
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
    }),
  });
  assert.deepEqual(spoofed, { prNumber: "", headSha: "", source: "none" });
  assert.equal(core2.outputs["pr-number"], "");

  const core3 = makeCore();
  const dispatched = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core: core3,
    env: sameRepoEnv({
      WORKFLOW_RUN_EVENT: "workflow_dispatch",
      WORKFLOW_RUN_HEAD_BRANCH: "main",
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
    }),
  });
  assert.deepEqual(dispatched, { prNumber: "1811", headSha: SHA_PR, source: "display-title-pr" });
});

test("resolveUnblockPrNumber returns none for held or session-owned PRs on workflow_run", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  for (const [label, reason] of [
    ["Session-Owned", "session-owned-pr"],
    ["do-not-merge", "hold-label-present"],
    ["needs-human", "hold-label-present"],
    ["needs-session", "hold-label-present"],
    ["needs-owner-decision", "hold-label-present"],
    ["security: outside-actor", "hold-label-present"],
    ["wip", "hold-label-present"],
    ["do-not-unblock", "hold-label-present"],
    ["no-auto-unblock", "hold-label-present"],
  ]) {
    const core = makeCore();
    const res = await resolveUnblockPrNumber({
      github: {
        rest: {
          pulls: {
            list: async () => ({
              data: [
                {
                  number: 200,
                  state: "open",
                  draft: false,
                  labels: [{ name: label }],
                  base: { ref: "main" },
                  head: { sha: SHA_PR, repo: { full_name: REPO_FULL_NAME } },
                },
              ],
            }),
          },
        },
      },
      context: { repo: REPO, payload: {} },
      core,
      env: sameRepoEnv({
        FAILED_HEAD_SHA: SHA_PR,
        WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
      }),
    });
    assert.deepEqual(res, { prNumber: "", headSha: "", source: "none", reason }, label);
    assert.equal(core.outputs["pr-number"], "", label);
    assert.deepEqual(core.notices, [`Unblock skipped pull request #200 (${reason}).`], label);
  }
});

test("resolveUnblockPrNumber skips a session-owned PR that the display title names by number", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const pull = {
    number: 1811,
    state: "open",
    draft: false,
    labels: [{ name: "session-owned" }],
    base: { ref: "main" },
    head: { ref: "feat/pr-1811", sha: SHA_PR, repo: { full_name: REPO_FULL_NAME } },
  };
  const res = await resolveUnblockPrNumber({
    github: { rest: { pulls: { get: async () => ({ data: pull }) } } },
    context: { repo: REPO, payload: {} },
    core,
    env: sameRepoEnv({
      WORKFLOW_RUN_EVENT: "pull_request",
      WORKFLOW_RUN_HEAD_BRANCH: "feat/pr-1811",
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
    }),
  });
  assert.equal(res.reason, "session-owned-pr");
  assert.equal(core.outputs["pr-number"], "");
});

test("resolveUnblockPrNumber returns none when display_title PR number returns HTTP 404", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const github = {
    rest: {
      pulls: {
        get: async () => {
          const err = new Error("Not Found");
          err.status = 404;
          throw err;
        },
      },
    },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core,
    env: sameRepoEnv({
      WORKFLOW_RUN_EVENT: "pull_request",
      WORKFLOW_RUN_HEAD_BRANCH: "feat/pr-99999",
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 99999",
    }),
  });
  assert.deepEqual(res, { prNumber: "", headSha: "", source: "none" });
  assert.equal(core.outputs["pr-number"], "");
  assert.equal(core.outputs["head-sha"], "");
});
