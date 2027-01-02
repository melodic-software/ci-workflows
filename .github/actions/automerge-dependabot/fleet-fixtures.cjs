"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { DEPENDABOT_ID, WEB_FLOW_ID } = require("./gate.cjs");
const { runOperation } = require("./fleet.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const HEAD = "a".repeat(40);
const MERGE_BASE = "d".repeat(40);
const SESSION_ID = 501;
const APP_SLUG = "melodic-standards-sync";
const REPOSITORY = "melodic-software/target";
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
const tier = (autoMergeUpdates, ecosystems = {}) => ({
  autoMergeUpdates,
  majorGate: "ai-review",
  skipAiReview: autoMergeUpdates.length > 0,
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
const PUBLIC = { visibility: "public" };
const SOURCE_FILE = { filename: "src/index.js", status: "modified" };
const WORKFLOW_FILE = { filename: ".github/workflows/ci.yml", status: "modified" };

const pull = (number = 7, overrides = {}) => ({
  number,
  node_id: `PR_${number}`,
  user: { id: DEPENDABOT_ID },
  title: `build: bump ${DEPENDENCY} from 6.0.0 to 6.1.0`,
  body: "",
  created_at: "2026-12-20T00:00:00Z",
  head: {
    sha: HEAD,
    ref: `dependabot/github_actions/${DEPENDENCY}-6.1.0`,
    repo: { full_name: REPOSITORY },
  },
  base: { ref: "main", sha: "b".repeat(40) },
  auto_merge: null,
  draft: false,
  ...overrides,
});
const sessionPull = (number = 7, overrides = {}) =>
  pull(number, {
    user: { id: SESSION_ID },
    title: "feat: secret title",
    head: { sha: HEAD, ref: "feat/x", repo: { full_name: REPOSITORY } },
    ...overrides,
  });
const commitWith = (message, overrides = {}) => ({
  sha: HEAD,
  author: { id: DEPENDABOT_ID },
  committer: { id: WEB_FLOW_ID },
  commit: { message, verification: { verified: true, reason: "valid" } },
  ...overrides,
});
const labels = (...names) => ({ totalCount: names.length, nodes: names.map((name) => ({ name })) });
const httpError = (status, message = "secret detail") =>
  Object.assign(new Error(message), { status });

const pullFacts = (overrides = {}) => ({
  state: "OPEN",
  isDraft: false,
  isInMergeQueue: false,
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
  headRefOid: HEAD,
  baseRefName: "main",
  labels: { totalCount: 0, nodes: [] },
  baseChanges: { nodes: [] },
  labelEvents: { pageInfo: { hasNextPage: false }, nodes: [] },
  queueEvents: { nodes: [{ __typename: "PullRequestCommit" }] },
  reviewThreads: { nodes: [] },
  ...overrides,
});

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

function createEndpoints({ errors, requestLog }) {
  const fail = (client, name) => {
    const error = Array.isArray(errors[name]) ? errors[name].shift() : errors[name];
    if (!error) return;
    client.log.error(`GET /repos/${REPOSITORY}/${name} - 500`);
    throw error;
  };
  const client = { log: { error: (line) => requestLog.push(line) } };
  const endpoint = (name, answer) => async (params) => {
    fail(client, name);
    return { data: typeof answer === "function" ? answer(params) : answer };
  };
  return { client, endpoint, fail: (name) => fail(client, name) };
}

function createReader(options, requestLog) {
  const { errors, contents, states } = options;
  const { client, endpoint, fail } = createEndpoints({ errors, requestLog });
  const stateReads = [...states];
  const about = { full_name: REPOSITORY, default_branch: "main", ...options.repository };
  return Object.assign(client, {
    rest: {
      repos: {
        get: endpoint("repo", about),
        getContent: endpoint("content", ({ path: file, ref }) => {
          const text = contents[`${ref}:${file}`] ?? contents[file];
          if (typeof text !== "string") throw httpError(404);
          return text;
        }),
        compareCommitsWithBasehead: endpoint("compare", ({ basehead }) => {
          assert.equal(basehead, `main...${HEAD}`);
          return { merge_base_commit: { sha: MERGE_BASE }, files: options.files };
        }),
        getCombinedStatusForRef: endpoint("commitStatus", options.commitStatus),
      },
      checks: { listForRef: endpoint("checkRuns", options.checkRuns) },
      actions: {
        listWorkflowRunsForRepo: endpoint("workflowRuns", ({ head_sha: head }) => {
          assert.equal(head, HEAD);
          return options.workflowRuns;
        }),
      },
      pulls: {
        list: endpoint("pulls", options.pulls),
        get: endpoint("pull", ({ pull_number: number }) =>
          options.pulls.find((candidate) => candidate.number === number),
        ),
        listCommits: endpoint("commits", options.commits ?? [commitWith(options.message)]),
        listFiles: endpoint("files", options.branchFiles ?? options.files),
      },
      issues: { listComments: endpoint("comments", options.comments) },
    },
    request: async (route) => {
      assert.equal(route, "GET /repos/{owner}/{repo}/rules/branches/{branch}");
      fail("rules");
      return { data: options.rules };
    },
    paginate: async (method, params) => (await method(params)).data,
    graphql: async (query) => {
      assert.match(query, /^query/u, "the reading client may not write");
      fail("state");
      const state = stateReads.length > 1 ? stateReads.shift() : stateReads[0];
      for (const [, name] of JSON.stringify(state.reviewThreads ?? {}).matchAll(/"(\w+)":/gu)) {
        assert.match(query, new RegExp(`\\b${name}\\b`, "u"), "a fact the job never asks for");
      }
      const facts = { changedFiles: options.files.length, ...state };
      return {
        repository: {
          pullRequest: pullFacts(facts),
          pullRequests: { pageInfo: { hasNextPage: false }, nodes: options.sameBranch },
        },
      };
    },
  });
}

function createWriter({ errors }, { mutations, posted, requestLog }) {
  const { client, endpoint, fail } = createEndpoints({ errors, requestLog });
  return Object.assign(client, {
    rest: {
      issues: {
        createComment: endpoint("createComment", (params) => {
          posted.push([params.issue_number, params.body]);
        }),
      },
    },
    graphql: async (query, variables) => {
      const mutation = /^mutation[^{]*\{\s*(\w+)/u.exec(query)?.[1];
      assert.ok(mutation, "the writing client may not read");
      if (mutation === "mergePullRequest") assert.match(query, /mergeMethod: SQUASH/u);
      if (mutation === "enqueuePullRequest") assert.doesNotMatch(query, /mergeMethod/u);
      if (variables.head) assert.match(query, /expectedHeadOid: \$head/u);
      fail(mutation);
      mutations.push([mutation, variables.id, variables.head]);
      return {};
    },
  });
}

const DEFAULTS = {
  repository: PUBLIC,
  rules: [CI_RULE],
  actors: [
    { id: SESSION_ID, kind: "human" },
    { id: DEPENDABOT_ID, kind: "bot" },
  ],
  message: commitMessage("6.0.0", "6.1.0", "minor"),
  comments: [],
  states: [{}],
  sameBranch: [],
  checkRuns: [{ id: 1, name: "CI Status", conclusion: "success", check_suite: { id: 1 } }],
  workflowRuns: [],
  commitStatus: { total_count: 0, state: "pending" },
  contents: {},
  errors: {},
  dryRun: false,
  sessions: false,
  reviewOnly: [],
  unproven: "",
};

/** Run both steps the way the workflow does, with one client that reads and one that writes. */
async function run(overrides = {}, operate = runOperation) {
  const options = {
    pulls: [pull()],
    files: [overrides.sessions ? SOURCE_FILE : WORKFLOW_FILE],
    ...DEFAULTS,
    ...overrides,
  };
  options.contents = {
    "docs/conventions/source-control.yaml": "standards_repository: melodic-software/standards\n",
    ...options.contents,
  };
  const directory = makeTemporaryDirectory("fleet-");
  const actorsFile = path.join(directory, "trusted-actors.json");
  fs.writeFileSync(actorsFile, JSON.stringify({ actors: options.actors }));
  const { core, lines, outputs } = fakeCore();
  const seen = { mutations: [], posted: [], requestLog: [] };
  const github = createReader(options, seen.requestLog);
  const env = {
    REPOSITORY,
    OPTIONS_JSON: JSON.stringify({
      "app-slug": APP_SLUG,
      "dry-run": options.dryRun,
      "session-pull-requests": options.sessions,
    }),
    PLAN_FILE: path.join(directory, "plan.json"),
    ...options.env,
  };
  const shared = {
    core,
    sleep: async () => {},
    readStandards: () => ({ text: policyWith(options.reviewOnly), actorsFile }),
    ...(options.realProver ? {} : { createProver: async () => () => async () => options.unproven }),
  };
  const plan = await operate({ github, env: { ...env, OPERATION: "evaluate" }, ...shared });
  let counts = plan && { ...plan.counts, queued: plan.merges.length };
  if (outputs["has-work"] === "true" && !options.dryRun) {
    options.beforeMerge?.(options);
    counts = await operate({
      github: createReader(options, seen.requestLog),
      env: { ...env, OPERATION: "merge", WRITE_TOKEN: "write" },
      getOctokit: () => createWriter(options, seen),
      ...shared,
    });
  }
  return { counts, outputs, log: lines.join("\n"), ...seen };
}

module.exports = {
  APP_SLUG,
  CI_RULE,
  DEPENDENCY,
  HEAD,
  QUEUE_RULE,
  REPOSITORY,
  WORKFLOW_FILE,
  commitMessage,
  commitWith,
  fakeCore,
  httpError,
  labels,
  policyWith,
  pull,
  run,
  sessionPull,
};
