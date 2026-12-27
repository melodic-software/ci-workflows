"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { DECISION, ISSUE_STATE, JOB_RESULT, PROMOTION_JOB } = require("./policy.cjs");
const { run } = require("./run.cjs");
const { RUN_URL, issueTracker } = require("../report-failure-issue/issue-tracker-fixture.cjs");

const TAG = "v1";
const BRANCH = "main";
const [OLD, GOOD, NEW, FOREIGN] = ["1", "2", "3", "f"].map((digit) => digit.repeat(40));
const HISTORY = [OLD, GOOD, NEW];
const { success, failure, skipped } = JOB_RESULT;

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

function relation(base, head) {
  const [from, to] = [base, head].map((name) =>
    HISTORY.indexOf(name === BRANCH ? HISTORY.at(-1) : name),
  );
  if (from < 0 || to < 0) return "diverged";
  if (from === to) return "identical";
  return to > from ? "ahead" : "behind";
}

function repository({ tagSha = null, tagType = "commit", readError } = {}) {
  const state = { tagSha, writes: [] };
  const tracker = issueTracker();
  const github = {
    ...tracker.client.github,
    rest: {
      ...tracker.client.github.rest,
      git: {
        getRef: async ({ ref }) => {
          assert.equal(ref, `tags/${TAG}`);
          if (readError) throw readError;
          if (state.tagSha === null) throw httpError(404);
          return { data: { object: { type: tagType, sha: state.tagSha } } };
        },
        createRef: async ({ ref, sha }) => {
          state.writes.push(["create", ref, sha]);
          state.tagSha = sha;
        },
        updateRef: async ({ ref, sha, force }) => {
          assert.equal(force, false);
          if (relation(state.tagSha, sha) !== "ahead") throw httpError(422);
          state.writes.push(["update", ref, sha]);
          state.tagSha = sha;
        },
      },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => ({
          data: { status: relation(...basehead.split("...")) },
        }),
      },
    },
  };
  return { state, tracker, github };
}

async function invoke(repo, { command, sha, canary = success, promotion }) {
  const outputs = {};
  const failures = [];
  const log = [];
  let summary = "";
  const core = {
    info: (line) => log.push(JSON.parse(line)),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    warning: (message) => failures.push(message),
    setFailed: (message) => failures.push(message),
    summary: {
      addRaw(text) {
        summary += text;
        return this;
      },
      write: async () => {},
    },
  };
  const needs = {
    "check-sandbox": { result: canary, outputs: {} },
    ...(promotion ? { [PROMOTION_JOB]: promotion } : {}),
  };
  await run({
    github: repo.github,
    core,
    context: { ...repo.tracker.client.context, sha },
    env: { COMMAND: command, NEEDS: JSON.stringify(needs), TAG, BRANCH },
  });
  return { outputs, failures, log, summary };
}

const promote = (repo, sha, canary) => invoke(repo, { command: "promote", sha, canary });
const report = (repo, sha, canary, promotion) =>
  invoke(repo, { command: "report", sha, canary, promotion });

test("the first commit that passes creates the tag, and a later one moves it", async () => {
  const repo = repository();
  const first = await promote(repo, GOOD);
  const second = await promote(repo, NEW);
  assert.deepEqual(repo.state.writes, [
    ["create", `refs/tags/${TAG}`, GOOD],
    ["update", `tags/${TAG}`, NEW],
  ]);
  for (const { outputs, failures } of [first, second]) {
    assert.equal(outputs.promoted, "true");
    assert.deepEqual(failures, []);
  }
  assert.match(second.summary, new RegExp(`\\(https://github\\.com/o/r/commit/${GOOD}\\)`, "u"));
  assert.deepEqual(second.log[0], {
    event: "stable-tag.promote",
    decision: DECISION.promote,
    tag: TAG,
    candidate: NEW,
    tagSha: GOOD,
    tagRelation: "ahead",
    onBranch: true,
    failedJobs: [],
  });
});

test("an older or an equal commit never moves the tag, and its run stays green", async () => {
  for (const [sha, decision] of [
    [OLD, DECISION.superseded],
    [GOOD, DECISION.current],
  ]) {
    const repo = repository({ tagSha: GOOD });
    const { outputs, failures } = await promote(repo, sha);
    assert.equal(outputs.decision, decision);
    assert.equal(outputs.promoted, "false");
    assert.deepEqual(failures, []);
    assert.deepEqual(repo.state.writes, []);
  }
});

test("a commit off the branch and a failed canary fail the promotion without a write", async () => {
  for (const [sha, canary, tagSha] of [
    [FOREIGN, success, GOOD],
    [FOREIGN, success, null],
    [NEW, failure, GOOD],
  ]) {
    const repo = repository({ tagSha });
    const { outputs, failures } = await promote(repo, sha, canary);
    assert.equal(outputs.promoted, "false");
    assert.equal(failures.length, 1);
    assert.deepEqual(repo.state.writes, []);
  }
});

test("a move that GitHub refuses is not reported as done", async () => {
  const repo = repository({ tagSha: OLD });
  repo.github.rest.git.updateRef = async () => {
    throw httpError(422);
  };
  await assert.rejects(promote(repo, GOOD), /HTTP 422/u);
  assert.equal(repo.state.tagSha, OLD);
});

test("only a missing tag counts as absent", async () => {
  const denied = repository({ readError: httpError(403) });
  await assert.rejects(promote(denied, GOOD), /HTTP 403/u);
  const annotated = repository({ tagSha: OLD, tagType: "tag" });
  await assert.rejects(promote(annotated, GOOD), /points to a tag, not to a commit/u);
  assert.deepEqual([...denied.state.writes, ...annotated.state.writes], []);
});

const FAILED = { result: failure, outputs: {} };
const SKIPPED = { result: skipped, outputs: {} };
const PROMOTED = { result: success, outputs: { promoted: "true" } };

test("one issue follows the canary from its first failure to the next promotion", async () => {
  const repo = repository({ tagSha: OLD });
  const { issues, comments, writes } = repo.tracker;

  const first = await report(repo, GOOD, failure, SKIPPED);
  assert.equal(first.outputs["issue-state"], ISSUE_STATE.open);
  const [issue] = issues;
  assert.deepEqual(issue.labels, ["recurring"]);
  assert.match(issue.body, /did not pass\. `v1` is on \[`1111111`\]/u);
  assert.match(issue.body, /^- `check-sandbox`: failure$/mu);
  assert.match(issue.body, /^Not a fix: /mu);
  assert.match(issue.body, /<!-- report-failure-issue: stable-tag-canary: v1 -->/u);

  issue.title = "Renamed by a person";
  await report(repo, GOOD, failure, SKIPPED);
  assert.equal(issues.length, 1);
  assert.equal(repo.state.tagSha, OLD);

  await promote(repo, NEW);
  const last = await report(repo, NEW, success, PROMOTED);
  assert.equal(last.outputs["issue-state"], ISSUE_STATE.close);
  assert.deepEqual(writes.slice(1), [
    ["comment", 1],
    ["comment", 1],
    ["closed", 1],
  ]);
  assert.match(comments.at(-1).body, new RegExp(`/commit/${NEW}\\).*${RUN_URL}$`, "u"));
});

test("a promotion that failed after a green canary opens the issue with its own cause", async () => {
  for (const [tagSha, sha, cause] of [
    [GOOD, NEW, /job that moves `v1` did not finish/u],
    [null, NEW, /`v1` does not exist yet/u],
    [GOOD, FOREIGN, /is not on `main` or does not descend from `v1`/u],
  ]) {
    const repo = repository({ tagSha });
    await report(repo, sha, success, FAILED);
    assert.match(repo.tracker.issues[0].body, cause);
  }
});

test("a re-run of an older commit leaves the issue alone, also when it fails", async () => {
  for (const canary of [success, failure]) {
    const repo = repository({ tagSha: NEW });
    const { outputs } = await report(repo, GOOD, canary, SKIPPED);
    assert.equal(outputs["issue-state"], ISSUE_STATE.none);
    assert.deepEqual(repo.tracker.writes, []);
  }
});

test("an unknown command stops before any read", async () => {
  const repo = repository({ readError: new Error("read") });
  await assert.rejects(invoke(repo, { command: "delete", sha: GOOD }), /promote, report/u);
});
