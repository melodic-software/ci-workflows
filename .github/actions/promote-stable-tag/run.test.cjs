"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DECISION,
  ISSUE_STATE,
  JOB_RESULT,
  PROMOTION_JOB,
  SANDBOX_JOB,
  TRIGGER_JOB,
} = require("./policy.cjs");
const { run } = require("./run.cjs");
const { RUN_URL, issueTracker } = require("../report-failure-issue/issue-tracker-fixture.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const TAG = "v1";
const BRANCH = "main";
const [OLD, GOOD, NEW, FOREIGN] = ["1", "2", "3", "f"].map((digit) => digit.repeat(40));
const SANDBOX = "5".repeat(40);
const HISTORY = [OLD, GOOD, NEW];
const { success, failure, skipped } = JOB_RESULT;
const CLEARED = { "trigger-trusted": "true", proceed: "true", reason: "ok" };
const REJECTED = { "trigger-trusted": "false", proceed: "false", reason: "untrusted-rerunner" };

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

function relation(base, head) {
  const [from, to] = [base, head].map((name) =>
    HISTORY.indexOf(name === BRANCH ? HISTORY.at(-1) : name),
  );
  if (from < 0 || to < 0) return "diverged";
  if (from === to) return "identical";
  return to > from ? "ahead" : "behind";
}

function repository({
  tagSha = null,
  tagType = "commit",
  readError,
  compareError,
  issues = [],
} = {}) {
  const state = { tagSha, writes: [], compareError, attempts: 0 };
  const tracker = issueTracker(issues);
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
        compareCommitsWithBasehead: async ({ basehead }) => {
          if (state.compareError) throw state.compareError;
          return { data: { status: relation(...basehead.split("...")) } };
        },
      },
    },
  };
  return { state, tracker, github };
}

async function invoke(
  repo,
  { command, sha, canary = success, promotion, verdict = CLEARED, runIdentity },
) {
  repo.state.attempts += 1;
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
    [SANDBOX_JOB]: { result: success, outputs: { sha: SANDBOX } },
    "check-sandbox": { result: canary, outputs: {} },
    [TRIGGER_JOB]: { result: success, outputs: verdict },
    ...(promotion ? { [PROMOTION_JOB]: promotion } : {}),
  };
  await run({
    github: repo.github,
    core,
    context: {
      ...repo.tracker.client.context,
      runAttempt: repo.state.attempts,
      ...runIdentity,
      sha,
    },
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      COMMAND: command,
      NEEDS: JSON.stringify(needs),
      TAG,
      BRANCH,
    },
  });
  return { outputs, failures, log, summary };
}

function insertIssueAfterFirstSearch({ github, tracker }, issue) {
  const searches = { count: 0 };
  const { paginate } = github;
  github.paginate = async (...args) => {
    const found = await paginate(...args);
    searches.count += 1;
    if (searches.count === 1) tracker.issues.unshift(issue);
    return found;
  };
  return searches;
}

const promote = (repo, sha, canary) => invoke(repo, { command: "promote", sha, canary });
const report = (repo, sha, canary, promotion, runIdentity) =>
  invoke(repo, { command: "report", sha, canary, promotion, runIdentity });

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
  assert.match(
    second.summary,
    new RegExp(
      `\\(https://github\\.com/melodic-software/pr-pipeline-sandbox/commit/${SANDBOX}\\)`,
      "u",
    ),
  );
  assert.deepEqual(second.log[0], {
    event: "stable-tag.promote",
    decision: DECISION.promote,
    tag: TAG,
    candidate: NEW,
    tagSha: GOOD,
    tagRelation: "ahead",
    onBranch: true,
    failedJobs: [],
    sandboxSha: SANDBOX,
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

test("a run that the trigger job did not clear never moves the tag", async () => {
  for (const verdict of [REJECTED, { ...CLEARED, proceed: "false" }, {}, undefined]) {
    const repo = repository({ tagSha: GOOD });
    const { outputs, failures } = await invoke(repo, {
      command: "promote",
      sha: NEW,
      verdict: verdict ?? null,
    });
    assert.equal(outputs.decision, DECISION.freeze);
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
  const unavailable = repository({ tagSha: OLD, compareError: httpError(503) });
  await assert.rejects(promote(unavailable, GOOD), /HTTP 503/u);
  for (const { state } of [denied, annotated, unavailable]) assert.deepEqual(state.writes, []);
});

const FAILED = { result: failure, outputs: {} };
const SKIPPED = { result: skipped, outputs: {} };
const PROMOTED = { result: success, outputs: { promoted: "true" } };

const CURRENT = { result: success, outputs: { promoted: "false" } };
const failureOf = (sha) => `<!-- canary-failure-sha:${sha} `;
const failureMarker = (sha, { runId, runAttempt }) =>
  `${failureOf(sha)}run:${runId} attempt:${runAttempt} -->`;
const FIRST_RUN = { runId: 41, runAttempt: 1 };
const TRACKING_MARKER = "<!-- report-failure-issue: stable-tag-canary: v1 -->";
const TITLE = "Fix the canary that holds back the v1 tag";

test("one issue follows the canary from its first failure to the next promotion", async () => {
  const repo = repository({ tagSha: OLD });
  const { issues, comments, writes } = repo.tracker;

  const first = await report(repo, GOOD, failure, SKIPPED);
  assert.equal(first.outputs["issue-state"], ISSUE_STATE.open);
  const [issue] = issues;
  assert.equal(issue.title, TITLE);
  assert.deepEqual(issue.labels, ["recurring"]);
  assert.match(
    issue.body,
    /^## Summary\n\n`v1` is on the newest commit of `main` that passes the canary\.\n\n## Motivation\n\nUntil then, the users of `v1` do not get/u,
  );
  assert.match(issue.body, /did not pass\. `v1` is on \[`1111111`\]/u);
  assert.match(issue.body, /^- `check-sandbox`: failure$/mu);
  assert.match(issue.body, new RegExp(`^Sandbox commit: .+/commit/${SANDBOX}\\)\\.$`, "mu"));
  assert.match(issue.body, /^Not a fix: /mu);
  assert.ok(issue.body.includes(TRACKING_MARKER));
  assert.ok(issue.body.includes(failureOf(GOOD)));

  issue.title = "Renamed by a person";
  issue.labels = [];
  await report(repo, NEW, failure, SKIPPED);
  assert.equal(issues.length, 1);
  assert.match(issue.body, new RegExp(`The canary of .+/commit/${NEW}\\) did not pass`, "u"));
  assert.ok(issue.body.includes(failureOf(NEW)));
  assert.ok(!issue.body.includes(failureOf(GOOD)), "the newer commit includes the older one");
  assert.deepEqual(comments, []);
  assert.equal(repo.state.tagSha, OLD);

  await promote(repo, NEW);
  const last = await report(repo, NEW, success, PROMOTED);
  assert.equal(last.outputs["issue-state"], ISSUE_STATE.close);
  assert.deepEqual(writes.slice(1), [
    ["updated", 1],
    ["comment", 1],
    ["closed", 1],
  ]);
  assert.match(comments.at(-1).body, new RegExp(`/commit/${NEW}\\).*${RUN_URL}$`, "u"));
});

test("the issue of a newer failing commit survives the promotion of an older one", async () => {
  const repo = repository({ tagSha: OLD });
  await report(repo, NEW, failure, SKIPPED);
  await promote(repo, GOOD);
  assert.equal(repo.state.tagSha, GOOD);
  const { outputs, failures } = await report(repo, GOOD, success, PROMOTED);
  assert.equal(outputs["issue-state"], ISSUE_STATE.none);
  assert.match(failures[0], /^#1 stays open: /u);
  assert.deepEqual(repo.tracker.writes, [["create", TITLE]]);
});

test("a failed re-run of an older commit does not hide the newer failing one", async () => {
  const repo = repository({ tagSha: OLD });
  await report(repo, NEW, failure, SKIPPED);
  await report(repo, GOOD, failure, SKIPPED);
  const [issue] = repo.tracker.issues;
  assert.ok(issue.body.includes(failureOf(NEW)));
  await promote(repo, GOOD);
  await report(repo, GOOD, success, PROMOTED);
  assert.notEqual(issue.state, "closed");
  await promote(repo, NEW);
  await report(repo, NEW, success, PROMOTED);
  assert.equal(issue.state, "closed");
});

test("a re-run that passes closes the issue of the commit that already has the tag", async () => {
  const repo = repository({ tagSha: GOOD });
  await report(repo, GOOD, failure, SKIPPED);
  assert.ok(repo.tracker.issues[0].body.includes(failureOf(GOOD)));
  const { outputs } = await report(repo, GOOD, success, CURRENT);
  assert.equal(outputs["issue-state"], ISSUE_STATE.close);
  assert.equal(repo.tracker.issues[0].state, "closed");
});

test("a pass closes the issue of the same commit only from a run newer than its failure", async () => {
  const failed = { runId: 50, runAttempt: 2 };
  for (const [passed, state] of [
    [{ runId: 49, runAttempt: 3 }, ISSUE_STATE.none],
    [{ runId: 50, runAttempt: 1 }, ISSUE_STATE.none],
    [failed, ISSUE_STATE.none],
    [{ runId: 50, runAttempt: 3 }, ISSUE_STATE.close],
    [{ runId: 51, runAttempt: 1 }, ISSUE_STATE.close],
  ]) {
    const repo = repository({ tagSha: GOOD });
    await report(repo, GOOD, failure, SKIPPED, failed);
    const [issue] = repo.tracker.issues;
    assert.ok(issue.body.includes(failureMarker(GOOD, failed)));
    const { outputs, failures } = await report(repo, GOOD, success, CURRENT, passed);
    const name = `run ${passed.runId}, attempt ${passed.runAttempt}`;
    assert.equal(outputs["issue-state"], state, name);
    assert.equal(issue.state === "closed", state === ISSUE_STATE.close, name);
    assert.equal(failures.length, state === ISSUE_STATE.close ? 0 : 1, name);
  }
});

test("a failed re-run of an older run does not hide the newer failure of the same commit", async () => {
  const newest = { runId: 52, runAttempt: 1 };
  const repo = repository({ tagSha: GOOD });
  await report(repo, GOOD, failure, SKIPPED, newest);
  await report(repo, GOOD, failure, SKIPPED, { runId: 50, runAttempt: 2 });
  const [issue] = repo.tracker.issues;
  assert.ok(issue.body.includes(failureMarker(GOOD, newest)));
  await report(repo, GOOD, success, CURRENT, { runId: 51, runAttempt: 2 });
  assert.notEqual(issue.state, "closed");
});

test("a promotion that the report does not find on the commit keeps the issue open", async () => {
  for (const tagSha of [null, OLD]) {
    const repo = repository({ tagSha });
    await report(repo, GOOD, failure, SKIPPED);
    const { outputs } = await report(repo, GOOD, success, PROMOTED);
    assert.equal(outputs["issue-state"], ISSUE_STATE.open);
    const [issue] = repo.tracker.issues;
    assert.notEqual(issue.state, "closed");
    assert.match(issue.body, /reported that it moved `v1`, but `v1` is not on that commit/u);
  }
});

test("only the issue that the report checked is written, whatever appears after the search", async () => {
  for (const [canary, promotion, writes] of [
    [failure, SKIPPED, [["updated", 1]]],
    [
      success,
      CURRENT,
      [
        ["comment", 1],
        ["closed", 1],
      ],
    ],
  ]) {
    const issueOf = (number, sha) => ({
      number,
      title: TITLE,
      user: { type: "Bot" },
      body: `${failureMarker(sha, FIRST_RUN)}\n${TRACKING_MARKER}`,
    });
    const repo = repository({ tagSha: GOOD, issues: [issueOf(1, OLD)] });
    const searches = insertIssueAfterFirstSearch(repo, issueOf(2, NEW));
    await report(repo, GOOD, canary, promotion);
    assert.deepEqual(repo.tracker.writes, writes);
    assert.equal(searches.count, 1);
  }
});

test("a failure without an issue opens its own, whatever appears after the search", async () => {
  const repo = repository({ tagSha: OLD });
  const body = `${failureMarker(NEW, FIRST_RUN)}\n${TRACKING_MARKER}`;
  insertIssueAfterFirstSearch(repo, { number: 1, title: TITLE, user: { type: "Bot" }, body });
  await report(repo, GOOD, failure, SKIPPED);
  assert.deepEqual(repo.tracker.writes, [["create", TITLE]]);
  assert.equal(repo.tracker.issues[0].body, body);
});

test("more than one marked issue draws a warning that names the tracked one", async () => {
  const marked = (number) => ({
    number,
    title: TITLE,
    user: { type: "Bot" },
    body: `${failureMarker(OLD, FIRST_RUN)}\n${TRACKING_MARKER}`,
  });
  const repo = repository({ tagSha: GOOD, issues: [marked(2), marked(1)] });
  const { failures } = await report(repo, GOOD, success, CURRENT);
  assert.deepEqual(failures, ['2 open issues match "stable-tag-canary: v1"; tracking #2.']);
  assert.deepEqual(repo.tracker.writes.at(-1), ["closed", 2]);
});

test("the promotion of a newer commit closes the issue of an older failing one", async () => {
  const repo = repository({ tagSha: OLD });
  await report(repo, GOOD, failure, SKIPPED);
  await promote(repo, NEW);
  const { outputs } = await report(repo, NEW, success, PROMOTED);
  assert.equal(outputs["issue-state"], ISSUE_STATE.close);
  assert.equal(repo.tracker.issues[0].state, "closed");
});

test("an issue whose failing commit is unknown or cannot be compared stays open", async () => {
  const marked = (body) => ({ number: 1, title: TITLE, user: { type: "Bot" }, body });
  for (const body of [
    TRACKING_MARKER,
    `${failureOf(OLD)}-->\n${TRACKING_MARKER}`,
    `${failureMarker(FOREIGN, FIRST_RUN)}\n${TRACKING_MARKER}`,
  ]) {
    const repo = repository({ tagSha: NEW, issues: [marked(body)] });
    const { outputs, failures } = await report(repo, NEW, success, CURRENT);
    assert.equal(outputs["issue-state"], ISSUE_STATE.none);
    assert.equal(failures.length, 1);
    assert.deepEqual(repo.tracker.writes, []);
  }
});

test("an unmarked issue with the same title and label is never touched", async () => {
  const unrelated = [
    { title: TITLE, user: { type: "Bot" }, labels: ["recurring"], body: "Filed by hand" },
    { title: TITLE, user: { type: "User" }, labels: ["recurring"], body: TRACKING_MARKER },
  ].map((issue, index) => ({ number: index + 1, ...issue }));
  const repo = repository({ tagSha: OLD, issues: structuredClone(unrelated) });
  await promote(repo, GOOD);
  await report(repo, GOOD, success, PROMOTED);
  assert.deepEqual(repo.tracker.writes, []);

  await report(repo, NEW, failure, SKIPPED);
  await promote(repo, NEW);
  await report(repo, NEW, success, PROMOTED);
  assert.deepEqual(repo.tracker.writes, [
    ["create", TITLE],
    ["comment", 3],
    ["closed", 3],
  ]);
  assert.deepEqual(repo.tracker.issues.slice(0, 2), unrelated);
});

test("a rejected trust verdict opens the issue although every job succeeded", async () => {
  for (const [verdict, reason] of [
    [REJECTED, "untrusted-rerunner"],
    [
      { ...CLEARED, proceed: "false", reason: "automation-lanes-disabled" },
      "automation-lanes-disabled",
    ],
    [{}, "missing"],
  ]) {
    const repo = repository({ tagSha: GOOD });
    const { outputs } = await invoke(repo, {
      command: "report",
      sha: NEW,
      verdict,
      promotion: SKIPPED,
    });
    assert.equal(outputs["issue-state"], ISSUE_STATE.open);
    assert.match(
      repo.tracker.issues[0].body,
      new RegExp(`^- \`verify-trigger\`: success, but .+ reason \`${reason}\`\\)$`, "mu"),
    );
  }
});

const UNREADABLE_TAGS = [
  [{ tagSha: OLD, tagType: "tag" }, /tag v1 points to a tag, not to a commit/u],
  [{ tagSha: OLD, compareError: httpError(503) }, /the read of v1 failed \(HTTP 503\)/u],
  [{ readError: httpError(403) }, /the read of v1 failed \(HTTP 403\)/u],
];

test("a tag that cannot be read still opens and updates the issue", async () => {
  for (const [fault, cause] of UNREADABLE_TAGS)
    for (const [canary, promotion, text] of [
      [failure, SKIPPED, /did not pass/u],
      [success, FAILED, /job that moves `v1` did not finish/u],
    ]) {
      const repo = repository(fault);
      const { outputs } = await report(repo, GOOD, canary, promotion);
      assert.equal(outputs.decision, DECISION.unknown);
      assert.equal(outputs["issue-state"], ISSUE_STATE.open);
      const [issue] = repo.tracker.issues;
      assert.match(issue.body, text);
      assert.match(issue.body, cause);
      assert.ok(issue.body.includes(RUN_URL));
      await report(repo, NEW, canary, promotion);
      assert.deepEqual(repo.tracker.writes, [
        ["create", TITLE],
        ["updated", 1],
      ]);
      assert.ok(issue.body.includes(failureOf(NEW)));
    }
});

test("a tag that cannot be read never closes the issue", async () => {
  for (const [fault] of UNREADABLE_TAGS) {
    const issue = {
      number: 1,
      title: TITLE,
      user: { type: "Bot" },
      body: `${failureMarker(OLD, FIRST_RUN)}\n${TRACKING_MARKER}`,
    };
    const repo = repository({ ...fault, issues: [issue] });
    const { outputs, failures } = await report(repo, NEW, success, PROMOTED);
    assert.equal(outputs["issue-state"], ISSUE_STATE.none);
    assert.equal(failures.length, 1);
    assert.deepEqual(repo.tracker.writes, []);
  }
});

test("a failure recorded while GitHub compares nothing is kept beside the older one", async () => {
  const repo = repository({ tagSha: OLD });
  await report(repo, NEW, failure, SKIPPED);
  repo.state.compareError = httpError(503);
  await report(repo, GOOD, failure, SKIPPED);
  repo.state.compareError = undefined;
  const [issue] = repo.tracker.issues;
  assert.ok(issue.body.includes(failureOf(NEW)) && issue.body.includes(failureOf(GOOD)));
  await promote(repo, GOOD);
  await report(repo, GOOD, success, PROMOTED);
  assert.notEqual(issue.state, "closed");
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
