"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { DEPENDABOT_ID, WEB_FLOW_ID } = require("./gate.cjs");
const { reviewActions } = require("./review-run-fixtures.cjs");
const { HOLD_LABELS, listTargets, runRepository } = require("./fleet.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const DEPENDENCY = "actions/setup-dotnet";
const commitMessage = (from, to, type) => `build: bump ${DEPENDENCY}

Bumps [${DEPENDENCY}](https://github.com/${DEPENDENCY}) from ${from} to ${to}.

---
updated-dependencies:
- dependency-name: ${DEPENDENCY}
  dependency-version: ${to}
  dependency-type: direct:production
  update-type: version-update:semver-${type}
...

Signed-off-by: dependabot[bot] <support@github.com>`;
const MINOR = commitMessage("6.0.0", "6.1.0", "minor");
const tier = (autoMergeUpdates, ecosystems = {}) => ({
  autoMergeUpdates,
  majorGate: "ai-review",
  ecosystems,
});
const policyWith = (reviewOnly) =>
  JSON.stringify({
    trustTiers: {
      own: tier(["patch", "minor"]),
      platform: tier(["patch", "minor"], { "github-actions": ["actions/*"] }),
      ecosystem: tier(["patch", "minor"]),
      community: { ...tier([]), nonMajorGate: "ai-review" },
    },
    autoMerge: { ecosystems: ["github-actions"], reviewOnly },
  });
const CI_RULE = {
  type: "required_status_checks",
  parameters: { required_status_checks: [{ context: "CI Status" }] },
};
const QUEUE_RULE = { type: "merge_queue" };

const pull = (number = 7, overrides = {}) => ({
  number,
  node_id: `PR_${number}`,
  user: { id: DEPENDABOT_ID },
  title: `build: bump ${DEPENDENCY} from 6.0.0 to 6.1.0`,
  body: "",
  head: {
    sha: HEAD,
    ref: `dependabot/github_actions/${DEPENDENCY}-6.1.0`,
  },
  base: { ref: "main", sha: "b".repeat(40) },
  auto_merge: null,
  draft: false,
  labels: [],
  ...overrides,
});
const WORKFLOW_FILE = {
  filename: ".github/workflows/ci.yml",
  status: "modified",
};
const LAST_PUSH = { __typename: "PullRequestCommit" };
const QUEUE_REMOVAL = { __typename: "RemovedFromMergeQueueEvent" };
const commit = (message) => ({
  sha: HEAD,
  author: { id: DEPENDABOT_ID },
  committer: { id: WEB_FLOW_ID },
  commit: { message, verification: { verified: true, reason: "valid" } },
});
const httpError = (status, message = "secret detail") =>
  Object.assign(new Error(message), { status });

function fakeCore() {
  const lines = [];
  const outputs = {};
  const add = (level) => (message) => lines.push(`${level}: ${message}`);
  const core = {
    info: add("info"),
    notice: add("notice"),
    warning: add("warning"),
    setFailed: add("failed"),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    summary: {
      addRaw: (text) => {
        lines.push(`summary: ${text}`);
        return core.summary;
      },
      write: async () => {},
    },
  };
  return { core, lines, outputs };
}

async function run({
  repository = { visibility: "public", default_branch: "main" },
  rules = [CI_RULE],
  pulls = [pull()],
  message = MINOR,
  commits = [commit(message)],
  files = [WORKFLOW_FILE],
  timeline = [LAST_PUSH],
  reviewOnly = [],
  comments = [],
  review = { runs: [] },
  states = [{ mergeStateStatus: "CLEAN" }],
  sourceControl = "standards_repository: melodic-software/standards\n",
  errors = {},
  dryRun = false,
} = {}) {
  const { core, lines } = fakeCore();
  const mutations = [];
  const requestLog = [];
  const stateReads = [...states];
  const fail = (name) => {
    if (!errors[name]) return;
    github.log.error(`GET /repos/melodic-software/target/${name} - 500`);
    throw errors[name];
  };
  const endpoint = (name, data) =>
    Object.assign(
      async () => {
        fail(name);
        return { data: typeof data === "function" ? data() : data };
      },
      { endpointName: name },
    );
  const reviewed = { repository: "melodic-software/target", prNumber: 7, headSha: HEAD };
  const github = {
    log: { error: (line) => requestLog.push(line) },
    rest: {
      repos: {
        get: endpoint("repo", repository),
        getContent: endpoint("content", () => {
          if (sourceControl === null) throw httpError(404);
          return sourceControl;
        }),
      },
      pulls: {
        list: endpoint("pulls", pulls),
        listCommits: endpoint("commits", commits),
        listFiles: endpoint("files", files),
      },
      issues: { listComments: endpoint("comments", comments) },
      actions: reviewActions(reviewed, review),
    },
    request: async (route) => {
      assert.equal(route, "GET /repos/{owner}/{repo}/rules/branches/{branch}");
      fail("rules");
      return { data: rules };
    },
    paginate: async (method, params) => (await method(params)).data,
    graphql: async (query, variables) => {
      const mutation = /^mutation[^{]*\{\s*(\w+)/u.exec(query)?.[1];
      if (!mutation) {
        fail("state");
        const state = stateReads.length > 1 ? stateReads.shift() : stateReads[0];
        return {
          repository: {
            pullRequest: {
              isInMergeQueue: false,
              timelineItems: { nodes: timeline },
              ...state,
            },
          },
        };
      }
      fail(mutation);
      mutations.push([mutation, variables.id, variables.head]);
      return {};
    },
  };
  const counts = await runRepository({
    github,
    core,
    env: {
      REPOSITORY: "melodic-software/target",
      APP_SLUG: "melodic-standards-sync",
      DRY_RUN: String(dryRun),
    },
    readStandards: () => ({ text: policyWith(reviewOnly) }),
    sleep: async () => {},
  });
  return { counts, mutations, log: lines.join("\n"), requestLog };
}

test("a ready in-tier update merges at its checked head where there is no queue", async () => {
  const { counts, mutations } = await run();
  assert.deepEqual(mutations, [["mergePullRequest", "PR_7", HEAD]]);
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
});

test("a ready in-tier update enters the merge queue where the branch has one", async () => {
  const { counts, mutations } = await run({
    rules: [CI_RULE, QUEUE_RULE],
    errors: {
      enablePullRequestAutoMerge: new Error("Pull request Pull request is in clean status"),
    },
    pulls: [pull(7, { auto_merge: { enabled_by: { login: "github-actions[bot]" } } })],
  });
  assert.deepEqual(mutations, [
    ["disablePullRequestAutoMerge", "PR_7", undefined],
    ["enqueuePullRequest", "PR_7", HEAD],
  ]);
  assert.equal(counts.queued, 1);
});

for (const mergeStateStatus of ["BLOCKED", "BEHIND", "DIRTY", "UNKNOWN"]) {
  test(`an update whose merge state is ${mergeStateStatus} waits`, async () => {
    const { counts, mutations } = await run({ states: [{ mergeStateStatus }] });
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  });
}

test("a merge state that GitHub is still working out is read again", async () => {
  const { counts } = await run({
    states: [{ mergeStateStatus: "UNKNOWN" }, { mergeStateStatus: "CLEAN" }],
  });
  assert.equal(counts.queued, 1);
});

test("a pull request of another author is not even counted", async () => {
  const { counts, mutations } = await run({
    pulls: [pull(7, { user: { id: 1, login: "dependabot[bot]" } })],
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 0 });
});

const signedBy = (overrides) => ({ ...commit(MINOR), ...overrides });
const ARMED = { auto_merge: { enabled_by: { login: "github-actions[bot]" } } };
for (const [label, options, reason] of [
  [
    "a commit by someone else before the Dependabot commit",
    { commits: [signedBy({ sha: "c", author: { id: 1 } }), commit(MINOR)] },
    /commit c is not a verified Dependabot commit/u,
  ],
  [
    "a Dependabot author name on a commit that GitHub did not sign",
    { commits: [signedBy({ committer: { id: 1 } })] },
    /is not a verified Dependabot commit/u,
  ],
  [
    "a Dependabot commit without a valid signature",
    {
      commits: [
        signedBy({
          commit: {
            message: MINOR,
            verification: { verified: false, reason: "unsigned" },
          },
        }),
      ],
    },
    /is not a verified Dependabot commit/u,
  ],
  [
    "a head that moved after the list was read",
    { commits: [signedBy({ sha: "d".repeat(40) })] },
    /head moved/u,
  ],
  [
    "a review-only dependency without a clean AI verdict",
    {
      reviewOnly: [{ repository: "melodic-software/target", dependency: DEPENDENCY }],
    },
    /review-only dependency and awaits a clean AI review verdict/u,
  ],
  [
    "a changed file that is not a dependency file",
    {
      files: [WORKFLOW_FILE, { filename: "src/a.cjs", status: "modified" }],
    },
    /src\/a\.cjs is modified, which a github-actions update does not do/u,
  ],
  ["a new workflow file", { files: [{ ...WORKFLOW_FILE, status: "added" }] }, /ci\.yml is added/u],
  ["no changed file", { files: [] }, /it changes no file/u],
  ...[...HOLD_LABELS].map((name) => [
    `an update with the label ${name}`,
    { pulls: [pull(7, { ...ARMED, labels: [{ name }] })] },
    /the label \S+ holds it/u,
  ]),
]) {
  test(`${label} is refused, and an earlier arm is taken back`, async () => {
    const { counts, mutations, log } = await run({
      pulls: [pull(7, ARMED)],
      ...options,
    });
    assert.deepEqual(mutations, [["disablePullRequestAutoMerge", "PR_7", undefined]]);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
    assert.match(log, reason);
  });
}

test("an update that the merge queue removed once is queued again", async () => {
  const { counts } = await run({ timeline: [LAST_PUSH, QUEUE_REMOVAL] });
  assert.equal(counts.queued, 1);
});

for (const [label, options] of [
  ["a draft", { pulls: [pull(7, { draft: true })] }],
  [
    "an update that the merge queue removed twice since its last push",
    { timeline: [QUEUE_REMOVAL, QUEUE_REMOVAL] },
  ],
  ["another base branch", { pulls: [pull(7, { base: { ref: "release", sha: "b".repeat(40) } })] }],
  [
    "an update already in the queue",
    { states: [{ mergeStateStatus: "CLEAN", isInMergeQueue: true }] },
  ],
]) {
  test(`${label} is left alone`, async () => {
    const { counts, mutations } = await run(options);
    assert.deepEqual(mutations, []);
    assert.equal(counts.skipped, 1);
  });
}

test("a major update without a clean AI verdict is left alone and disarmed", async () => {
  const { counts, mutations } = await run({
    message: commitMessage("6.0.0", "7.0.0", "major"),
    pulls: [
      pull(7, {
        title: `build: bump ${DEPENDENCY} from 6.0.0 to 7.0.0`,
        auto_merge: { enabled_by: { login: "github-actions[bot]" } },
      }),
    ],
  });
  assert.deepEqual(mutations, [["disablePullRequestAutoMerge", "PR_7", undefined]]);
  assert.equal(counts.skipped, 1);
});

const MAJOR = {
  message: commitMessage("6.0.0", "7.0.0", "major"),
  pulls: [pull(7, { title: `build: bump ${DEPENDENCY} from 6.0.0 to 7.0.0` })],
};
const CLEAN_COMMENT = {
  user: { login: "melodic-automation-lanes[bot]" },
  body: `<!-- automation-review-pull-request -->
<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=pass code=pass security=pass code_findings=0 security_findings=0 -->`,
};

test("a major update merges after the review run that Dependabot started passed", async () => {
  const { mutations } = await run({ ...MAJOR, review: {} });
  assert.deepEqual(mutations, [["mergePullRequest", "PR_7", HEAD]]);
});

test("a verdict comment that no review run wrote merges nothing", async () => {
  const { mutations, log } = await run({ ...MAJOR, comments: [CLEAN_COMMENT] });
  assert.deepEqual(mutations, []);
  assert.match(log, /no review run that Dependabot started passed on this commit/u);
});

test("a review whose provider was at its limit merges nothing", async () => {
  const code_review = { verdict: "pass", provenance: "degraded-deterministic", findings_count: 0 };
  const { mutations } = await run({ ...MAJOR, review: { file: { code_review } } });
  assert.deepEqual(mutations, []);
});

for (const [label, options] of [
  ["CI Status is not a required check", { rules: [QUEUE_RULE] }],
  ["the repository does not use standards", { sourceControl: null }],
]) {
  test(`nothing merges when ${label}, and the log says so`, async () => {
    const { counts, mutations, log } = await run(options);
    assert.deepEqual(mutations, []);
    assert.equal(counts.skipped, 1);
    assert.match(log, /^warning: melodic-software\/target: /mu);
  });
}

for (const name of ["repo", "rules", "pulls"]) {
  test(`an unreadable ${name} fails the repository and changes nothing`, async () => {
    const { mutations, log } = await run({
      errors: { [name]: httpError(500) },
    });
    assert.deepEqual(mutations, []);
    assert.match(log, /^failed: melodic-software\/target: .*\(HTTP 500\)/mu);
    assert.doesNotMatch(log, /secret detail/u);
  });
}

test("one pull request that cannot be read does not stop the next", async () => {
  const { counts, log } = await run({
    pulls: [pull(7), pull(8)],
    errors: { commits: httpError(500) },
  });
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 2 });
  assert.match(log, /^failed: /mu);
});

test("a dry run changes nothing and says what it would do", async () => {
  const { counts, mutations, log } = await run({
    dryRun: true,
    pulls: [
      pull(7),
      pull(8, {
        title: "not what the commit says",
        auto_merge: { enabled_by: { login: "github-actions[bot]" } },
      }),
    ],
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 1, skipped: 1, failed: 0 });
  assert.match(log, /Dry run: would merge #7/u);
  assert.match(log, /summary: .*dry run/iu);
});

for (const repository of [
  { visibility: "private", default_branch: "main" },
  { visibility: "internal", default_branch: "main" },
  { default_branch: "main" },
]) {
  for (const [label, options] of [
    ["a merge", {}],
    ["a dry run", { dryRun: true }],
    ["a gate refusal", { pulls: [pull(4711, { title: "other" })] }],
    [
      "a disarm",
      {
        pulls: [
          pull(4711, {
            title: "other",
            auto_merge: { enabled_by: { login: "x" } },
          }),
        ],
      },
    ],
    ["a failed read", { errors: { commits: httpError(500, DEPENDENCY) } }],
    ["a failed merge", { errors: { mergePullRequest: httpError(403, `#4711 ${DEPENDENCY}`) } }],
    ["a wait", { states: [{ mergeStateStatus: "BLOCKED" }] }],
    ["no policy", { sourceControl: "standards_repository: x/y\n" }],
  ]) {
    test(`with visibility=${repository.visibility}, ${label} logs only counts`, async () => {
      const { log, requestLog } = await run({
        repository,
        pulls: [pull(4711)],
        ...options,
      });
      assert.doesNotMatch(log, /4711|setup-dotnet|build: bump|x\/y/u);
      assert.deepEqual(requestLog, []);
      assert.match(log, /summary: \| melodic-software\/target \| \d+ \| \d+ \| \d+ \|/u);
    });
  }
}

async function list(repositories, results) {
  const { core, lines, outputs } = fakeCore();
  const github = {
    rest: { pulls: { list: "list" } },
    paginate: async (_method, { owner, repo }) => {
      const result = results[`${owner}/${repo}`];
      if (result instanceof Error) throw result;
      return result;
    },
  };
  await listTargets({
    github,
    core,
    env: { OWNER: "melodic-software", REPOSITORIES: repositories },
  });
  return { log: lines.join("\n"), outputs };
}

test("only repositories with open Dependabot pull requests get a job, and an unreadable one keeps its job", async () => {
  const { log, outputs } = await list(
    "melodic-software/a, melodic-software/b\nmelodic-software/.c",
    {
      "melodic-software/a": [pull(4711), { user: { id: 1 } }],
      "melodic-software/b": [{ user: { id: 1 } }],
      "melodic-software/.c": httpError(404),
    },
  );
  assert.deepEqual(JSON.parse(outputs.matrix), {
    include: [
      { repository: "melodic-software/a", name: "a" },
      { repository: "melodic-software/.c", name: ".c" },
    ],
  });
  assert.equal(outputs["has-work"], "true");
  assert.match(log, /melodic-software\/a: 1 open/u);
  assert.doesNotMatch(log, /4711|secret detail/u);
});

test("no open Dependabot pull request means no job", async () => {
  const { outputs } = await list("melodic-software/a", {
    "melodic-software/a": [],
  });
  assert.equal(outputs["has-work"], "false");
});

for (const repositories of ["", "other/a", "melodic-software/a/b", "melodic-software/a$(id)"]) {
  test(`the repository list ${JSON.stringify(repositories)} is refused`, async () => {
    const { log, outputs } = await list(repositories, {});
    assert.match(log, /^failed: /mu);
    assert.equal(outputs.matrix, undefined);
  });
}

test("the labels that hold an update are the ones that PR Check Contract blocks on", () => {
  const contract = fs.readFileSync(
    path.join(__dirname, "../pr-require-checks/check-contract/run.sh"),
    "utf8",
  );
  const defaults = [
    ...contract.matchAll(/^(?:DO_NOT_MERGE|HOLD)_LABEL="\$\{\w+:-([\w-]+)\}"$/gmu),
  ].map(([, name]) => name);
  assert.deepEqual(new Set(HOLD_LABELS), new Set(defaults));
});

test("each repository gets its own token, and a dry run cannot write", () => {
  const workflow = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../../workflows/pr-automerge-dependabot-fleet.yml"),
      "utf8",
    ),
  );
  assert.equal(workflow.on.workflow_call.inputs["dry-run"].default, true);
  const [mint, select] = workflow.jobs["select-repositories"].steps;
  const list = mint.with;
  assert.equal(list["permission-pull-requests"], "read");
  assert.deepEqual(
    Object.keys(list).filter((key) => key.startsWith("permission-")),
    ["permission-pull-requests"],
  );
  assert.match(list.repositories, /^\S+ inputs\.repositories \S+$/u);
  assert.equal(mint["continue-on-error"], true);
  assert.match(select.with.token, / steps\.token\.outputs\.token \|\| github\.token /u);
  const job = workflow.jobs["automerge-dependabot-prs"];
  assert.equal(job.strategy["fail-fast"], false);
  const token = job.steps[0].with;
  assert.match(token.repositories, /^\S+ matrix\.name \S+$/u);
  assert.equal(token["permission-actions"], "read");
  for (const name of ["permission-contents", "permission-pull-requests"]) {
    assert.match(token[name], / inputs\.dry-run && 'read' \|\| 'write' /u);
  }
  assert.match(token["permission-workflows"], / !inputs\.dry-run && 'write' \|\| '' /u);
});
