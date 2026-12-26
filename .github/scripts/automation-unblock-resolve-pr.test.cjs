const assert = require("node:assert/strict");
const { test } = require("node:test");

const SHA_PR = "d3202abc6420ba73a1ab8563c95bb9ac557ad5e1";
const SHA_MAIN = "1d0b5289d3b198fe876a15107533e5aff42dad91";
const REPO = { owner: "melodic-software", repo: "standards" };

async function loadOps() {
  return await import("./automation-unblock-ops.mjs");
}

function makeCore() {
  const outputs = {};
  return {
    outputs,
    setOutput(key, value) {
      outputs[key] = value;
    },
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

test("resolveUnblockPrNumber resolves PR from workflow_run display_title SHA when pull_requests is empty", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const calls = [];
  const github = {
    rest: {
      pulls: {
        list: async (params) => {
          calls.push(params);
          return {
            data: [
              {
                number: 1806,
                state: "open",
                draft: false,
                base: { ref: "main" },
                head: {
                  sha: SHA_PR,
                  repo: { full_name: "melodic-software/standards" },
                },
              },
            ],
          };
        },
      },
    },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: {
      repo: REPO,
      payload: {
        repository: { default_branch: "main" },
        workflow_run: {
          conclusion: "failure",
          display_title: `PR review ${SHA_PR}`,
          head_branch: "main",
          head_sha: SHA_MAIN,
          pull_requests: [],
        },
      },
    },
    core,
    env: {
      INPUT_PR_NUMBER: "",
      FAILED_HEAD_SHA: SHA_MAIN,
      WORKFLOW_RUN_CONCLUSION: "failure",
      WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
      WORKFLOW_RUN_HEAD_BRANCH: "main",
      DEFAULT_BRANCH: "main",
    },
  });
  assert.deepEqual(res, { prNumber: "1806", headSha: SHA_PR, source: "display-title-sha" });
  assert.equal(core.outputs["pr-number"], "1806");
  assert.equal(core.outputs["head-sha"], SHA_PR);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].head, undefined);
});

test("resolveUnblockPrNumber ignores non-failure runs, drafts, and fork PRs", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core1 = makeCore();
  const resSuccess = await resolveUnblockPrNumber({
    github: { rest: { pulls: { list: async () => ({ data: [] }) } } },
    context: { repo: REPO, payload: {} },
    core: core1,
    env: {
      INPUT_PR_NUMBER: "",
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_CONCLUSION: "success",
      DEFAULT_BRANCH: "main",
    },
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
                head: { sha: SHA_PR, repo: { full_name: "melodic-software/standards" } },
              },
            ],
          }),
        },
      },
    },
    context: { repo: REPO, payload: {} },
    core: core2,
    env: {
      INPUT_PR_NUMBER: "",
      FAILED_HEAD_SHA: SHA_PR,
      WORKFLOW_RUN_CONCLUSION: "failure",
      WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
      DEFAULT_BRANCH: "main",
    },
  });
  assert.equal(resFork.prNumber, "");
  assert.equal(core2.outputs["pr-number"], "");
});

test("resolveUnblockPrNumber resolves PR number from display_title when review ran on pull_request", async () => {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = makeCore();
  const github = {
    rest: {
      pulls: {
        get: async ({ pull_number }) => ({
          data: {
            number: pull_number,
            state: "open",
            draft: false,
            base: { ref: "main" },
            head: { sha: SHA_PR, repo: { full_name: "melodic-software/standards" } },
          },
        }),
      },
    },
  };
  const res = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core,
    env: {
      INPUT_PR_NUMBER: "",
      WORKFLOW_RUN_CONCLUSION: "failure",
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 1811",
      DEFAULT_BRANCH: "main",
    },
  });
  assert.deepEqual(res, { prNumber: "1811", headSha: SHA_PR, source: "display-title-pr" });
  assert.equal(core.outputs["pr-number"], "1811");
  assert.equal(core.outputs["head-sha"], SHA_PR);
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
    env: {
      INPUT_PR_NUMBER: "",
      WORKFLOW_RUN_CONCLUSION: "failure",
      WORKFLOW_RUN_DISPLAY_TITLE: "PR review 99999",
      DEFAULT_BRANCH: "main",
    },
  });
  assert.deepEqual(res, { prNumber: "", headSha: "", source: "none" });
  assert.equal(core.outputs["pr-number"], "");
  assert.equal(core.outputs["head-sha"], "");
});
