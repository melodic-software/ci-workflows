import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import {
  CI_WORKFLOWS_REPOSITORY,
  DEPENDABOT_USER_ID,
  FIRST_PARTY_WORKFLOW_REFS,
  WEB_FLOW_USER_ID,
} from "#automation-core/code-hosting";

import { main, parseOptions, verifyReviewVerdict } from "./verify.mjs";
import { makeReviewRun, makeTelemetry, SHA_A, SHA_B } from "./verify-test-fixtures.mjs";

const require = createRequire(import.meta.url);
const {
  DEPENDENCY,
  commitMessage,
  policyWith,
} = require("../../automerge-dependabot/fleet-fixtures.cjs");

const REPO = "acme/app";
const NUMBER = 9;
const HUMAN = { id: 501, login: "maintainer", type: "User" };
const SYNC = { id: 502, login: "melodic-standards-sync[bot]", type: "Bot" };
const DEPENDABOT = { id: DEPENDABOT_USER_ID, login: "dependabot[bot]", type: "Bot" };
const MANAGED = ".editorconfig";
const RUN_ID = 100;
const VERDICT_JOB = "Review Pull Request / Publish Pipeline Verdict";
const TRIGGER_JOB = "Resolve Review Trigger / Resolve Dispatch Review";
const shared = (name) => ({
  path: `${CI_WORKFLOWS_REPOSITORY}/.github/workflows/${name}@${FIRST_PARTY_WORKFLOW_REFS.tag}`,
});

const standardsDir = mkdtempSync(path.join(os.tmpdir(), "queued-reviews-"));
after(() => rmSync(standardsDir, { recursive: true, force: true }));
for (const [file, content] of [
  ["distribution/dest-paths.json", JSON.stringify({ targets: { [REPO]: [MANAGED] } })],
  [
    "components/trusted-actors/trusted-actors.json",
    JSON.stringify({
      version: 1,
      actors: [
        { id: HUMAN.id, login: HUMAN.login, kind: "human" },
        { id: SYNC.id, login: SYNC.login, kind: "bot" },
      ],
    }),
  ],
  ["components/dependabot-policy/policy.json", policyWith([])],
]) {
  const target = path.join(standardsDir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const pull = (overrides = {}) => ({
  number: NUMBER,
  created_at: "2026-12-21T09:00:00Z",
  title: "feat: change the app",
  user: HUMAN,
  head: { sha: SHA_A, ref: "feat/change", repo: { full_name: REPO } },
  base: { ref: "main", sha: SHA_B, repo: { default_branch: "main" } },
  commits: 1,
  changed_files: 1,
  ...overrides,
});
const verification = { verified: true, reason: "valid" };
const commitBy = (author, overrides = {}) => ({
  sha: SHA_A,
  author,
  committer: { id: WEB_FLOW_USER_ID },
  commit: { message: "chore: sync", verification },
  ...overrides,
});
const afterChecks = (overrides = {}) =>
  makeReviewRun(overrides.id ?? RUN_ID, {
    event: "workflow_run",
    head_branch: "main",
    head_sha: SHA_B,
    display_title: `PR review ${SHA_A}`,
    run_started_at: "2026-12-21T10:00:00Z",
    actor: HUMAN,
    triggering_actor: HUMAN,
    referenced_workflows: [
      shared("review-pull-request.yml"),
      shared("pr-review-resolve-trigger.yml"),
    ],
    ...overrides,
  });
const byHand = (overrides = {}) =>
  afterChecks({
    id: RUN_ID + 1,
    event: "workflow_dispatch",
    display_title: `PR review ${NUMBER}`,
    ...overrides,
  });
const byPullRequest = (overrides = {}) =>
  afterChecks({ ...later, event: "pull_request", head_sha: SHA_A, ...overrides });
const OFF_MAIN = "d".repeat(40);
const unfinished = { status: "in_progress", conclusion: null };
const withoutRecords = { hasRecords: false };
const failed = { conclusion: "failure" };
const rerunLater = { run_started_at: "2026-12-21T12:00:00Z" };
const later = { id: RUN_ID + 5, run_started_at: "2026-12-21T11:00:00Z" };

function artifactsOf(runs) {
  return runs
    .filter(({ hasRecords }) => hasRecords !== false)
    .flatMap(({ id }) =>
      ["review-state", "otel-review"].map((kind, index) => ({
        id: id * 10 + index,
        name: `automation-${kind}-${NUMBER}-${id}-1`,
        expired: false,
        workflow_run: { id },
      })),
    );
}

function fakeGitHub({
  pr = pull(),
  ahead = [],
  runs = [],
  commits = [],
  files = [],
  exemptPaths,
} = {}) {
  const queued = [...ahead, pr];
  const artifacts = artifactsOf(runs);
  const job = (name) => ({ id: 1, name, status: "completed", conclusion: "success" });
  const answers = [
    [/\/runs\?head_sha=/u, () => ({ workflow_runs: runs.filter((run) => run.head_sha === SHA_A) })],
    [
      /\/runs\?event=(\w+)/u,
      ([, event]) => ({ workflow_runs: runs.filter((run) => run.event === event) }),
    ],
    [
      /\/runs\/(\d+)\/artifacts/u,
      ([, id]) => ({ artifacts: artifacts.filter((a) => a.workflow_run.id === Number(id)) }),
    ],
    [
      /\/runs\/\d+(\/attempts\/\d+)?\/jobs/u,
      () => ({ jobs: [job(VERDICT_JOB), job(TRIGGER_JOB)] }),
    ],
    [
      /check-suites\/(\d+)\/check-runs\?check_name=([^&]+)/u,
      ([, suite, name]) => {
        const run = runs.find(({ check_suite_id: id }) => id === Number(suite));
        const check = { ...job(decodeURIComponent(name)), app: { slug: "github-actions" } };
        return { check_runs: run?.hasRecords === false ? [] : [check] };
      },
    ],
    [/\/pulls\/\d+\/commits/u, () => commits],
    [/\/pulls\/\d+\/files/u, () => files],
    [/\/pulls\/(\d+)$/u, ([, number]) => queued.find((entry) => entry.number === Number(number))],
    [/\/comments/u, () => []],
    [/\/git\/ref\/heads\/main$/u, () => ({ object: { sha: SHA_B } })],
    [
      new RegExp(`/compare/${SHA_B}\\.\\.\\.(\\w+)`, "u"),
      ([, sha]) => ({ status: sha === SHA_B ? "identical" : "diverged" }),
    ],
  ];
  function rest(endpoint) {
    for (const [pattern, answer] of answers) {
      const match = pattern.exec(endpoint);
      if (match) return answer(match);
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  }
  const gh = {
    rest,
    queryMergeQueue: () => ({
      data: {
        repository: {
          mergeQueue: {
            entries: {
              totalCount: queued.length,
              nodes: queued.map(({ number }, index) => ({
                position: index + 1,
                pullRequest: { number },
              })),
            },
          },
        },
      },
    }),
    readArtifactFile(_repo, id, member) {
      const runId = Math.floor(id / 10);
      if (member === "telemetry.jsonl") {
        return makeTelemetry({ runId, attempt: 1, pr: NUMBER, repo: REPO });
      }
      if (member !== "review-state.json") return "";
      const passed = { verdict: "pass", provenance: "", findings_count: 0 };
      return JSON.stringify({
        pr_number: NUMBER,
        head_sha: SHA_A,
        base_ref: "main",
        code_review: passed,
        security_review: passed,
      });
    },
  };
  const request = async (route) => {
    if (route.includes("/contents/")) {
      if (!exemptPaths) {
        throw Object.assign(new Error("HTTP 404"), { status: 404 });
      }
      return { text: async () => JSON.stringify({ exemptPathsPattern: exemptPaths }) };
    }
    return { json: async () => rest(route) };
  };
  return { gh, request };
}

async function runQueueCheck(t, scenario, { event = "merge_group", options = {} } = {}) {
  const { gh, request } = fakeGitHub(scenario);
  const errors = [];
  t.mock.method(process.stdout, "write", () => true);
  t.mock.method(process.stderr, "write", (text) => errors.push(text));
  const env = {
    EVENT_NAME: event,
    GITHUB_REF: `refs/heads/gh-readonly-queue/main/pr-${NUMBER}-${SHA_B}`,
    GITHUB_REPOSITORY: REPO,
    OPTIONS_JSON: JSON.stringify({ "review-event": "workflow_run", ...options }),
  };
  const status = await main(env, gh, { request, checkOutStandards: () => standardsDir });
  t.mock.restoreAll();
  return { status, error: errors.join("") };
}

const syncFile = { filename: MANAGED, status: "modified" };
const syncPull = (overrides = {}) =>
  pull({
    title: "chore: sync standards components",
    user: SYNC,
    head: { sha: SHA_A, ref: "chore/standards-sync", repo: { full_name: REPO } },
    ...overrides,
  });
const sync = (overrides = {}) => ({
  pr: syncPull(),
  commits: [commitBy(SYNC)],
  files: [syncFile],
  ...overrides,
});
const update = (type, to) => ({
  pr: pull({
    title: `build: bump ${DEPENDENCY} from 6.0.0 to ${to}`,
    user: DEPENDABOT,
    head: {
      sha: SHA_A,
      ref: `dependabot/github_actions/${DEPENDENCY}-7`,
      repo: { full_name: REPO },
    },
  }),
  commits: [
    commitBy(DEPENDABOT, {
      commit: { message: commitMessage("6.0.0", to, type), verification },
    }),
  ],
  files: [{ filename: ".github/workflows/ci.yml", status: "modified" }],
});

describe("a merge group whose reviews start after the checks", () => {
  for (const [name, scenario] of [
    ["the review that its checks started passed", { runs: [afterChecks()] }],
    ["the review that a trusted person started passed", { runs: [byHand()] }],
    ["a review passed after a failed one", { runs: [afterChecks(failed), afterChecks(later)] }],
    [
      "a skipped run follows the review that passed",
      {
        runs: [afterChecks(), byPullRequest({ conclusion: "skipped" })],
      },
    ],
    [
      "a review that it started passed after one that the checks started",
      { runs: [afterChecks(), byPullRequest()] },
    ],
    [
      "a later run was cancelled before its review",
      {
        runs: [
          afterChecks(),
          afterChecks({ ...later, ...withoutRecords, conclusion: "cancelled" }),
        ],
      },
    ],
    ["it is a standards sync", sync()],
    [
      "it is a standards sync whose trigger still runs",
      sync({ runs: [afterChecks({ ...unfinished, ...withoutRecords })] }),
    ],
    [
      "it is a standards sync whose own run is unfinished",
      sync({ runs: [byPullRequest({ ...unfinished, ...withoutRecords })] }),
    ],
    [
      "it is a standards sync whose own run was cancelled",
      sync({ runs: [byPullRequest({ ...withoutRecords, conclusion: "cancelled" })] }),
    ],
    [
      "a person has just started the review of another pull request",
      {
        runs: [
          afterChecks(),
          byHand({
            ...later,
            ...unfinished,
            ...withoutRecords,
            display_title: `PR review ${NUMBER + 1}`,
          }),
        ],
      },
    ],
    [
      "it is a standards sync whose own run started no review",
      sync({ runs: [byPullRequest(withoutRecords)] }),
    ],
    ["it is a Dependabot update that merges without a review", update("minor", "6.1.0")],
  ]) {
    test(`passes when ${name}`, async (t) => {
      assert.deepEqual(await runQueueCheck(t, scenario), { status: 0, error: "" });
    });
  }

  for (const [name, scenario] of [
    ["no review ran", {}],
    ["its review failed", { runs: [afterChecks(failed)] }],
    ["its review still runs", { runs: [afterChecks(unfinished)] }],
    [
      "a newer review has only started",
      { runs: [afterChecks(), afterChecks({ ...later, ...unfinished, ...withoutRecords })] },
    ],
    [
      "a person's newer review has only started",
      { runs: [afterChecks(), byHand({ ...later, ...unfinished, ...withoutRecords })] },
    ],
    [
      "a person's newer review failed before its first record",
      { runs: [afterChecks(), byHand({ ...later, ...failed, ...withoutRecords })] },
    ],
    [
      "a newer review failed before its first record",
      { runs: [afterChecks(), afterChecks({ ...later, ...failed, ...withoutRecords })] },
    ],
    [
      "a person's review of a sync failed while another run is unfinished",
      sync({ runs: [byHand(failed), byPullRequest({ ...unfinished, ...withoutRecords })] }),
    ],
    [
      "an older run ran again and failed",
      { runs: [afterChecks(later), afterChecks({ ...rerunLater, ...failed })] },
    ],
    [
      "a review failed after one that passed",
      { runs: [afterChecks(), afterChecks({ ...later, ...failed })] },
    ],
    [
      "the review read another commit",
      { runs: [afterChecks({ display_title: `PR review ${SHA_B}` })] },
    ],
    [
      "someone else started a review in the name of Dependabot",
      { runs: [afterChecks({ display_title: `Dependabot review ${SHA_A}` })] },
    ],
    [
      "an untrusted person started the review",
      { runs: [byHand({ actor: { ...HUMAN, id: 999 } })] },
    ],
    ["a Dependabot update needs a review", update("major", "7.0.0")],
    ["the review that a person started for a sync failed", sync({ runs: [byHand(failed)] })],
    ["the review of a sync still runs", sync({ runs: [byPullRequest(unfinished)] })],
    ["only its own branch reports a passed review", { runs: [byPullRequest()] }],
    [
      "a review that it started failed after one that passed",
      { runs: [afterChecks(), byPullRequest(failed)] },
    ],
    [
      "a review that it started still runs after one that passed",
      { runs: [afterChecks(), byPullRequest(unfinished)] },
    ],
    [
      "its own branch reports a pass after the review failed",
      { runs: [afterChecks(failed), byPullRequest()] },
    ],
    [
      "a person started the review from a commit outside main",
      { runs: [byHand({ head_sha: OFF_MAIN })] },
    ],
    [
      "only the sync ahead of it needs no review",
      sync({
        pr: pull({ head: { ...pull().head, sha: SHA_B } }),
        ahead: [syncPull({ number: 8 })],
      }),
    ],
    [
      "the pull request ahead of a sync has no review",
      sync({ ahead: [pull({ number: 8, head: { ...pull().head, sha: SHA_B } })] }),
    ],
    ["a sync has another author id", sync({ pr: syncPull({ user: { ...SYNC, id: 999 } }) })],
    ["a sync has a commit of someone else", sync({ commits: [commitBy(HUMAN)] })],
    [
      "a sync has a commit that GitHub did not make",
      sync({ commits: [commitBy(SYNC, { committer: { id: SYNC.id } })] }),
    ],
    [
      "a sync has an unverified commit",
      sync({
        commits: [
          commitBy(SYNC, { commit: { verification: { verified: false, reason: "unsigned" } } }),
        ],
      }),
    ],
    [
      "a sync changes an unmanaged file",
      sync({ files: [{ ...syncFile, filename: "src/app.js" }] }),
    ],
    ["a sync deletes a file", sync({ files: [{ ...syncFile, status: "removed" }] })],
    ["the repository wants this sync reviewed", sync({ exemptPaths: "docs/.*" })],
  ]) {
    test(`fails with the way to correct it when ${name}`, async (t) => {
      const { status, error } = await runQueueCheck(t, scenario);
      assert.equal(status, 1);
      assert.match(error, /Fix: .*trusted person.*Not a fix: /u);
    });
  }

  test("refuses the event that the review waits for", async (t) => {
    const { status, error } = await runQueueCheck(
      t,
      { runs: [afterChecks()] },
      { event: "pull_request" },
    );
    assert.equal(status, 1);
    assert.match(error, /each would wait for the other/u);
  });

  test("refuses a list of trusted actors that it would not read", async (t) => {
    const { status, error } = await runQueueCheck(
      t,
      { runs: [afterChecks()] },
      { options: { "trusted-actors-file": "trusted-actors.json" } },
    );
    assert.equal(status, 1);
    assert.match(error, /trusted-actors-file has no effect.*Fix: remove the option/u);
  });

  test("refuses an unknown review event", async (t) => {
    const { status, error } = await runQueueCheck(t, {}, { options: { "review-event": "push" } });
    assert.equal(status, 1);
    assert.match(error, /review-event must be one of pull_request, workflow_run/u);
  });
});

test("without the option, a review that the checks started does not count", () => {
  const { gh } = fakeGitHub({ runs: [afterChecks()] });
  const options = parseOptions(
    JSON.stringify({
      repository: REPO,
      "github-ref": `refs/heads/gh-readonly-queue/main/pr-${NUMBER}-${SHA_B}`,
    }),
    {},
  );
  assert.throws(
    () => verifyReviewVerdict({ gh, eventName: "merge_group", prNumber: "", headSha: "", options }),
    /no passing trusted review run/u,
  );
});
