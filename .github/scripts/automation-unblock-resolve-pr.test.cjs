const assert = require("node:assert/strict");
const { test } = require("node:test");

const SHA_PR = "d3202abc6420ba73a1ab8563c95bb9ac557ad5e1";
const SHA_MAIN = "1d0b5289d3b198fe876a15107533e5aff42dad91";
const REPO = { owner: "melodic-software", repo: "standards" };
const REPO_FULL_NAME = "melodic-software/standards";
const REPO_ID = "1276312837";
const REVIEW_WORKFLOW_PATH = ".github/workflows/on-pull-request-review.yml";
const REVIEW_RUN_ID = "53109138405";
const LANES_APP = { login: "melodic-automation-lanes[bot]", type: "Bot" };
const reviewStatus = (overrides = {}) => ({
  context: "Pull Request Review",
  state: "failure",
  description: "Review outcome: rejected",
  creator: LANES_APP,
  target_url: `https://github.com/${REPO_FULL_NAME}/actions/runs/${REVIEW_RUN_ID}`,
  ...overrides,
});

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
    WORKFLOW_RUN_ID: REVIEW_RUN_ID,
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
    env: sameRepoEnv({ FAILED_HEAD_SHA: SHA_PR, WORKFLOW_RUN_CONCLUSION: "success" }),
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
    paginate: async () => [reviewStatus()],
    rest: {
      repos: {},
      pulls: {
        get: async ({ pull_number }) => ({
          data: {
            number: pull_number,
            state: "open",
            draft: false,
            base: { ref: "main" },
            head: { ref: "feat/pr-1811", sha: SHA_PR, repo: { full_name: REPO_FULL_NAME } },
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

const SHA_QUEUE = "7c1f0f2f6f0a4e0a9a7be0c5d1ce6c2f0c9a5b31";
const SHA_QUEUE_BASE = "0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b";

const QUEUE_RUN_CREATED_AT = "2026-12-31T20:00:00Z";

async function resolveQueueRun({
  pull = {},
  env = {},
  compare,
  headRunCreatedAt = "2026-12-31T19:00:00Z",
} = {}) {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = { ...makeCore(), infos: [], warnings: [] };
  core.info = (message) => core.infos.push(message);
  core.warning = (message) => core.warnings.push(message);
  const compared = [];
  const github = {
    rest: {
      pulls: {
        get: async ({ pull_number }) => ({
          data: {
            number: pull_number,
            state: "open",
            draft: false,
            labels: [],
            base: { ref: "main" },
            head: { ref: "feat/queued", sha: SHA_PR, repo: { full_name: REPO_FULL_NAME } },
            ...pull,
          },
        }),
        list: async () => ({ data: [] }),
      },
      actions: {
        listWorkflowRunsForRepo: async ({ head_sha: headSha, created }) => {
          const isListed = headSha === SHA_PR && `<${headRunCreatedAt}` < created;
          return { data: { total_count: isListed ? 1 : 0 } };
        },
      },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          compared.push(basehead);
          if (compare) return compare();
          return { data: { merge_base_commit: { sha: SHA_QUEUE_BASE } } };
        },
      },
    },
  };
  const resolved = await resolveUnblockPrNumber({
    github,
    context: { repo: REPO, payload: {} },
    core,
    env: sameRepoEnv({
      WORKFLOW_RUN_EVENT: "merge_group",
      WORKFLOW_RUN_PATH: ".github/workflows/pr-require-checks.yml",
      WORKFLOW_RUN_HEAD_BRANCH: `gh-readonly-queue/main/pr-255-${SHA_MAIN}`,
      WORKFLOW_RUN_CREATED_AT: QUEUE_RUN_CREATED_AT,
      FAILED_HEAD_SHA: SHA_QUEUE,
      ...env,
    }),
  });
  return { core, compared, resolved };
}

test("a failed queue run names its pull request, the failed test merge, and the base commit under it", async () => {
  const { core, compared } = await resolveQueueRun();
  assert.deepEqual(core.outputs, {
    "pr-number": "255",
    "head-sha": SHA_QUEUE,
    "merge-group-base-sha": SHA_QUEUE_BASE,
  });
  assert.deepEqual(compared, [`main...${SHA_QUEUE}`]);
});

test("a failed queue run resolves its pull request when the base branch contains slashes", async () => {
  const { core, compared } = await resolveQueueRun({
    pull: { base: { ref: "release/2026/pr-7" } },
    env: {
      DEFAULT_BRANCH: "release/2026/pr-7",
      WORKFLOW_RUN_HEAD_BRANCH: `gh-readonly-queue/release/2026/pr-7/pr-267-${SHA_MAIN}`,
    },
  });
  assert.equal(core.outputs["pr-number"], "267");
  assert.deepEqual(compared, [`release/2026/pr-7...${SHA_QUEUE}`]);
});

for (const [name, change, notices = []] of [
  ["a draft", { pull: { draft: true } }],
  ["a closed pull request", { pull: { state: "closed" } }],
  [
    "a held pull request",
    { pull: { labels: [{ name: "do-not-merge" }] } },
    ["Unblock skipped pull request #255 (hold-label-present)."],
  ],
  [
    "a pull request from a fork",
    { pull: { head: { sha: SHA_PR, repo: { full_name: "attacker/standards" } } } },
  ],
  ["a pull request into another branch", { pull: { base: { ref: "release/1" } } }],
  [
    "a pull request with a newer commit than the test merge",
    { headRunCreatedAt: "2026-12-31T20:05:00Z" },
    ["Unblock skipped pull request #255 (pushed-after-queue-run)."],
  ],
  [
    "a run of another repository",
    {
      env: {
        WORKFLOW_RUN_HEAD_REPO_ID: "9999999",
        WORKFLOW_RUN_HEAD_REPO_FULL_NAME: "attacker/standards",
      },
    },
  ],
  ["a cancelled run", { env: { WORKFLOW_RUN_CONCLUSION: "cancelled" } }],
]) {
  test(`a queue run starts nothing for ${name}`, async () => {
    const control = await resolveQueueRun();
    assert.equal(control.core.outputs["pr-number"], "255", "the same run without the change");
    const { core, compared } = await resolveQueueRun(change);
    assert.deepEqual(core.outputs, { "pr-number": "", "head-sha": "", "merge-group-base-sha": "" });
    assert.deepEqual(core.notices, notices);
    assert.deepEqual(compared, []);
  });
}

test("a queue run with an unreadable branch name starts nothing and says so", async () => {
  const branch = "gh-readonly-queue/main/pr-255";
  const { core } = await resolveQueueRun({ env: { WORKFLOW_RUN_HEAD_BRANCH: branch } });
  assert.equal(core.outputs["pr-number"], "");
  assert.equal(core.warnings.length, 1);
  assert.match(core.warnings[0], /gh-readonly-queue\/main\/pr-255/u);
});

test("a queue run whose base commit cannot be read still starts the unblock", async () => {
  const { core } = await resolveQueueRun({
    compare: async () => {
      throw Object.assign(new Error("Not Found"), { status: 404 });
    },
  });
  assert.equal(core.outputs["pr-number"], "255");
  assert.equal(core.outputs["head-sha"], SHA_QUEUE);
  assert.equal(core.outputs["merge-group-base-sha"], "");
  assert.equal(core.infos.length, 1);
});

const REVIEWED_PR = 2735;
const OTHER_PR = 1811;
const REVIEWED_BRANCH = "feat/reviewed";
const SHA_OTHER = "5e0bdb27b03179b5a694e950398d834336316e0b";
const openPull = (number, ref, sha, overrides = {}) => ({
  number,
  state: "open",
  draft: false,
  labels: [],
  base: { ref: "main" },
  head: { ref, sha, repo: { full_name: REPO_FULL_NAME } },
  ...overrides,
});

const REVIEW_RUNS = {
  workflow_dispatch: {
    WORKFLOW_RUN_HEAD_BRANCH: "main",
    WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${REVIEWED_PR}`,
    FAILED_HEAD_SHA: SHA_MAIN,
  },
  pull_request: {
    WORKFLOW_RUN_HEAD_BRANCH: REVIEWED_BRANCH,
    WORKFLOW_RUN_DISPLAY_TITLE: `PR review ${SHA_PR}`,
    FAILED_HEAD_SHA: SHA_PR,
  },
};

async function resolveReviewRun(event, { pull = {}, others = [], statuses, env = {} } = {}) {
  const { resolveUnblockPrNumber } = await loadOps();
  const core = { ...makeCore(), warnings: [] };
  core.warning = (message) => core.warnings.push(message);
  const pulls = [
    openPull(OTHER_PR, "feat/other", SHA_OTHER),
    ...others,
    openPull(REVIEWED_PR, REVIEWED_BRANCH, SHA_PR, pull),
  ];
  const statusesOf = statuses ?? { [SHA_PR]: [reviewStatus()] };
  const list = async ({ head }) =>
    pulls.filter((pr) => pr.state === "open" && (!head || head === `${REPO.owner}:${pr.head.ref}`));
  const listCommitStatusesForRef = async ({ ref }) => {
    if (statusesOf instanceof Error) throw statusesOf;
    return statusesOf[ref] ?? [];
  };
  await resolveUnblockPrNumber({
    github: {
      paginate: async (method, params) => method(params),
      rest: {
        pulls: {
          list,
          get: async ({ pull_number }) => ({
            data: pulls.find(({ number }) => number === pull_number),
          }),
        },
        repos: { listCommitStatusesForRef },
      },
    },
    context: { repo: REPO, payload: {} },
    core,
    env: sameRepoEnv({ WORKFLOW_RUN_EVENT: event, ...REVIEW_RUNS[event], ...env }),
  });
  return core;
}

async function assertReviewRunStarts(event) {
  const { outputs } = await resolveReviewRun(event);
  assert.equal(outputs["pr-number"], String(REVIEWED_PR), "the same run without the change");
  assert.equal(outputs["head-sha"], SHA_PR);
}

const NOT_REVIEWED = [
  `Unblock skipped pull request #${REVIEWED_PR} (head-not-reviewed-by-this-run).`,
];
const HELD = [`Unblock skipped pull request #${REVIEWED_PR} (hold-label-present).`];

for (const event of Object.keys(REVIEW_RUNS)) {
  test(`a failed review that ${event} started names its pull request and the reviewed commit`, async () => {
    await assertReviewRunStarts(event);
  });

  test(`a review that ${event} started counts while its rejection is not recorded yet`, async () => {
    const waiting = reviewStatus({ state: "pending", description: "Waits for approval" });
    const { outputs } = await resolveReviewRun(event, { statuses: { [SHA_PR]: [waiting] } });
    assert.equal(outputs["head-sha"], SHA_PR);
  });

  for (const [name, change, notices = []] of [
    ["a draft", { pull: { draft: true } }],
    ["a closed pull request", { pull: { state: "closed" } }],
    ["the label needs-human", { pull: { labels: [{ name: "needs-human" }] } }, HELD],
    [
      "a pull request from a fork",
      {
        pull: {
          head: { ref: REVIEWED_BRANCH, sha: SHA_PR, repo: { full_name: "attacker/standards" } },
        },
      },
    ],
    ["a pull request into another branch", { pull: { base: { ref: "release/1" } } }],
    [
      "a run of a fork",
      {
        env: {
          WORKFLOW_RUN_HEAD_REPO_ID: "9999999",
          WORKFLOW_RUN_HEAD_REPO_FULL_NAME: "attacker/standards",
        },
      },
    ],
    ["a run that passed", { env: { WORKFLOW_RUN_CONCLUSION: "success" } }],
    ["a run without an id", { env: { WORKFLOW_RUN_ID: "" } }, NOT_REVIEWED],
    ["a commit without a review status", { statuses: {} }, NOT_REVIEWED],
    [
      "a commit that a newer run reviewed",
      {
        statuses: {
          [SHA_PR]: [
            reviewStatus({ target_url: `https://github.com/${REPO_FULL_NAME}/actions/runs/9` }),
            reviewStatus(),
          ],
        },
      },
      NOT_REVIEWED,
    ],
    [
      "a status that links a run of another repository",
      {
        statuses: {
          [SHA_PR]: [
            reviewStatus({
              target_url: `https://github.com/attacker/standards/actions/runs/${REVIEW_RUN_ID}`,
            }),
          ],
        },
      },
      NOT_REVIEWED,
    ],
    ...[
      ["a person", { login: "author", type: "User" }],
      ["the token of a workflow", { login: "github-actions[bot]", type: "Bot" }],
      ["a person named like the lanes App", { ...LANES_APP, type: "User" }],
      ["a deleted account", null],
    ].map(([writer, creator]) => [
      `a status that ${writer} wrote`,
      { statuses: { [SHA_PR]: [reviewStatus({ creator })] } },
      NOT_REVIEWED,
    ]),
    [
      "a status of another check",
      { statuses: { [SHA_PR]: [reviewStatus({ context: "Other" })] } },
      NOT_REVIEWED,
    ],
  ]) {
    test(`a review that ${event} started starts nothing for ${name}`, async () => {
      await assertReviewRunStarts(event);
      const { outputs, notices: said } = await resolveReviewRun(event, change);
      assert.deepEqual(outputs, { "pr-number": "", "head-sha": "", "merge-group-base-sha": "" });
      assert.deepEqual(said, notices);
    });
  }

  test(`a review that ${event} started starts nothing and names the permission when the status cannot be read`, async () => {
    const statuses = Object.assign(new Error("Resource not accessible"), { status: 403 });
    const { outputs, notices, warnings } = await resolveReviewRun(event, { statuses });
    assert.equal(outputs["pr-number"], "");
    assert.match(notices[0], /review-status-unreadable/u);
    assert.match(warnings[0], /grant 'statuses: read'/u);
  });
}

test("a review started by hand does not count for a commit that was pushed after it", async () => {
  await assertReviewRunStarts("workflow_dispatch");
  const { outputs, notices } = await resolveReviewRun("workflow_dispatch", {
    pull: { head: { ref: REVIEWED_BRANCH, sha: SHA_QUEUE, repo: { full_name: REPO_FULL_NAME } } },
  });
  assert.equal(outputs["pr-number"], "");
  assert.deepEqual(notices, NOT_REVIEWED);
});

test("a review started by hand on the branch of an author names no pull request", async () => {
  for (const title of [`PR review ${REVIEWED_PR}`, `PR review ${SHA_PR}`, "anything"]) {
    const { outputs } = await resolveReviewRun("workflow_dispatch", {
      env: {
        WORKFLOW_RUN_HEAD_BRANCH: REVIEWED_BRANCH,
        WORKFLOW_RUN_DISPLAY_TITLE: title,
        FAILED_HEAD_SHA: SHA_PR,
      },
    });
    assert.equal(outputs["pr-number"], "", title);
  }
});

test("an author who renames the review run on a branch cannot redirect the round to another pull request", async () => {
  const everywhere = { [SHA_PR]: [reviewStatus()], [SHA_OTHER]: [reviewStatus()] };
  for (const [title, expected] of [
    [`PR review ${OTHER_PR}`, ""],
    [`PR review ${SHA_OTHER}`, String(REVIEWED_PR)],
  ]) {
    const { outputs } = await resolveReviewRun("pull_request", {
      statuses: everywhere,
      env: { WORKFLOW_RUN_DISPLAY_TITLE: title },
    });
    assert.equal(outputs["pr-number"], expected, title);
  }
});

test("an author cannot redirect the round to another pull request with the same commit", async () => {
  await assertReviewRunStarts("pull_request");
  const { outputs } = await resolveReviewRun("pull_request", {
    pull: { state: "closed" },
    others: [openPull(OTHER_PR + 1, "feat/same-commit", SHA_PR)],
  });
  assert.equal(outputs["pr-number"], "");
});
