"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  agentResult,
  HEAD_1,
  LANES_BOT,
  load,
  postWithDetails,
  round,
  roundMarker,
} = require("./automation-unblock-publish-harness.cjs");

const HEAD_2 = "2".repeat(40);

async function post(comments, env, opts) {
  return (await postWithDetails(comments, env, opts)).writes;
}

const pushed = (sha, attempt) => round(sha, attempt, { PUSHED: "true" });
const failedPush = (sha, attempt) => round(sha, attempt, { PATCH_NAME: "fix.patch" });
const escalation = (sha) => ({
  ELIGIBLE: "false",
  EVAL_STATUS: "escalate-max-rounds",
  SHOULD_ESCALATE: "true",
  MARKER: roundMarker(sha, 1),
  OLD_HEAD_SHA: sha,
});

async function recorded(comments) {
  const { parseLatestUnblockMarker } = await import("#automation-core");
  const { countPushFailuresForHead } = await load("automation-unblock-ops.mjs");
  const { attempt, sha } = parseLatestUnblockMarker(comments.map(({ body }) => body));
  return {
    attempt,
    sha,
    failures: [HEAD_1, HEAD_2].map((head) => countPushFailuresForHead(comments, head)),
  };
}

test("a second round updates the comment the first one wrote", async () => {
  const comments = [];
  assert.deepEqual(await post(comments, pushed(HEAD_1, 1)), ["create"]);
  assert.deepEqual(await post(comments, pushed(HEAD_2, 2)), ["update 1"]);
  assert.deepEqual(await recorded(comments), { attempt: 2, sha: HEAD_2, failures: [0, 0] });
});

test("a post without a round limit names the default limit", async () => {
  const comments = [];
  await post(comments, { ...pushed(HEAD_1, 1), MAX_ROUNDS: "" });
  assert.match(comments[0].body, /round 1\/2\b/iu);
});

const policyOf = (overrides) => ({ REVIEW_POLICY: JSON.stringify(overrides) });

test("a post without a round limit names the limit of the repository", async () => {
  const comments = [];
  await post(comments, {
    ...pushed(HEAD_1, 1),
    MAX_ROUNDS: "",
    ...policyOf({ maxRepairRounds: 3 }),
  });
  assert.match(comments[0].body, /round 1\/3\b/iu);
});

test("the limit of the repository decides after how many failed pushes a session is asked for", async () => {
  for (const [limit, labels] of [
    [1, [["needs-session"]]],
    [3, [[], [], ["needs-session"]]],
  ]) {
    const comments = [];
    for (const expected of labels) {
      const env = { ...failedPush(HEAD_1, 1), ...policyOf({ maxPushFailuresPerCommit: limit }) };
      assert.deepEqual((await postWithDetails(comments, env)).addedLabels, expected);
    }
  }
});

test("a wrong review policy is refused", async () => {
  const env = { ...failedPush(HEAD_1, 1), ...policyOf({ maxPushFailuresPerCommit: 0 }) };
  await assert.rejects(
    post([], env),
    /maxPushFailuresPerCommit: Expected a whole number from 1 to 10/u,
  );
});

for (const [name, env, failures] of [
  ["a failed push", failedPush(HEAD_2, 2), [0, 1]],
  ["an escalation", escalation(HEAD_2), [0, 0]],
]) {
  test(`${name} keeps the recorded round`, async () => {
    const comments = [];
    await post(comments, pushed(HEAD_1, 1));
    assert.deepEqual(await post(comments, env), ["update 1"]);
    assert.deepEqual(await recorded(comments), { attempt: 1, sha: HEAD_1, failures });
  });
}

test("recorded push failures survive later posts and still add up", async () => {
  const comments = [];
  await post(comments, failedPush(HEAD_1, 1));
  await post(comments, failedPush(HEAD_2, 1));
  assert.deepEqual((await recorded(comments)).failures, [1, 1]);
  await post(comments, escalation(HEAD_2));
  assert.deepEqual((await recorded(comments)).failures, [1, 1]);
  await post(comments, failedPush(HEAD_2, 1));
  assert.deepEqual((await recorded(comments)).failures, [1, 2]);
  assert.equal(comments.length, 1);
});

test("the newest of several unblock comments is updated", async () => {
  const comments = [];
  await post(comments, pushed(HEAD_1, 1));
  comments.push({ ...comments[0], id: 2 });
  assert.deepEqual(await post(comments, pushed(HEAD_2, 2)), ["update 2"]);
});

for (const [name, user] of [
  ["a person", { type: "User", login: "melodic-automation-lanes" }],
  ["another bot", { type: "Bot", login: "dependabot[bot]" }],
]) {
  test(`a comment by ${name} with the same marker is left alone`, async () => {
    const body = `${roundMarker(HEAD_1, 3)}\n<!-- automation-unblock-push-failures: 2 head=${HEAD_2} -->`;
    const comments = [{ id: 1, user, body }];
    assert.deepEqual(await post(comments, failedPush(HEAD_2, 1)), ["create"]);
    assert.equal(comments[0].body, body);
    assert.deepEqual(await recorded([comments[1]]), {
      attempt: undefined,
      sha: undefined,
      failures: [0, 1],
    });
  });
}

test("a run that finishes late does not lower the recorded round", async () => {
  const comments = [];
  await post(comments, pushed(HEAD_2, 3));
  await post(comments, pushed(HEAD_1, 2));
  const { attempt, sha } = await recorded(comments);
  assert.deepEqual([attempt, sha], [3, HEAD_2]);
});

test("a comment that could not be rendered leaves the recorded one alone", async () => {
  const comments = [];
  await post(comments, pushed(HEAD_1, 1));
  const [{ body }] = comments;
  assert.deepEqual(await post(comments, failedPush(HEAD_2, 2), { render: false }), ["create"]);
  assert.equal(comments[0].body, body);
  assert.deepEqual(await recorded(comments), { attempt: 1, sha: HEAD_1, failures: [0, 1] });
});

test("a comment deleted during the run is written again", async () => {
  const comments = [];
  await post(comments, pushed(HEAD_1, 1));
  assert.deepEqual(await post(comments, pushed(HEAD_2, 2), { deleted: 1 }), ["create"]);
});

test("one of our comments that only quotes the marker is left alone", async () => {
  const body = "Look for `<!-- automation-unblock-pull-request -->` first.";
  const comments = [{ id: 1, user: LANES_BOT, body }];
  assert.deepEqual(await post(comments, pushed(HEAD_1, 1)), ["create"]);
  assert.equal(comments[0].body, body);
});

test("a round that needs a person is recorded even when its job failed", async () => {
  const comments = [];
  const result = agentResult({
    status: "needs-human",
    resolved_threads: [{ id: "PRRT_1", reply: "Fixed" }],
  });
  await post(comments, round(HEAD_1, 1, { ...result, CLOSING_FAILED: "true" }));
  assert.equal((await recorded(comments)).attempt, 1);
});

test("a round that could not close its threads is tried once more", async () => {
  const comments = [];
  const result = agentResult({
    status: "no-changes",
    resolved_threads: [{ id: "PRRT_1", reply: "Fixed" }],
  });
  const run = { ...round(HEAD_1, 1, { CLOSING_FAILED: "true" }), ...result };
  await post(comments, run);
  assert.equal((await recorded(comments)).attempt, undefined);
  assert.match(comments[0].body, /closing-failed/u);
  assert.match(comments[0].body, /could not close all of the review threads/iu);
  const second = await postWithDetails(comments, run);
  const { attempt, failures } = await recorded(comments);
  assert.deepEqual([attempt, failures], [1, [2, 0]]);
  assert.match(comments[0].body, /needs-session/u);
  assert.doesNotMatch(comments[0].body, /needs-human/u);
  assert.deepEqual(second.addedLabels, ["needs-session"]);
  assert.equal(second.outputs["escalation-label"], "needs-session");
});

for (const [name, env, reason] of [
  [
    "a rejected push",
    { PATCH_NAME: "fix.patch", PUSHED: "false", PUSH_REJECTED_REASON: "restricted workflow path" },
    "restricted workflow path: the primary design would change",
  ],
  [
    "a used-up turn limit",
    { AGENT_OUTCOME: "failure", FAILURE_CLASS: "max-turns" },
    "unblock agent exceeded max-turns cap: the primary design would change",
  ],
]) {
  test(`an owner stop keeps its status and adds no label after ${name}`, async () => {
    const artifact = agentResult({
      status: "needs-human",
      summary: "Stopped.",
      escalation_reason: "the primary design would change",
    });
    const comments = [];
    const { addedLabels, outputs } = await postWithDetails(
      comments,
      round(HEAD_1, 1, { ...artifact, ...env }),
    );
    assert.deepEqual(addedLabels, []);
    assert.equal(outputs["unblock-status"], "needs-human");
    assert.ok(comments[0].body.includes(reason), comments[0].body);
  });
}

for (const [mode, mergeState, drafts] of [
  ["fix-checks", "blocked", []],
  ["resolve-rejection", "blocked", []],
  ["resolve-threads", "blocked", ["PR_7"]],
  ["rebase", "blocked", ["PR_7"]],
  ["rebase", "dirty", []],
  ["resolve-threads", "draft", []],
  ["resolve-threads", "clean", ["PR_7"]],
  ["fix-checks", "unstable", ["PR_7"]],
  ["fix-checks", "clean", ["PR_7"]],
  ["fix-checks", "unknown", ["PR_7"]],
]) {
  test(`after an owner stop of ${mode} a pull request in the state ${mergeState} cannot merge`, async () => {
    const comments = [];
    const artifact = agentResult({ status: "needs-human", summary: "Stopped." });
    const stopped = round(HEAD_1, 1, { ...artifact, TARGET_MODE: mode });
    const run = await postWithDetails(comments, stopped, { mergeState });
    assert.deepEqual(run.drafts, drafts);
    assert.deepEqual(run.addedLabels, []);
    assert.match(comments[0].body, /Stopped\./u);
  });
}

test("no other stop turns a pull request into a draft", async () => {
  const artifact = agentResult({ status: "needs-session", summary: "Stopped." });
  const run = await postWithDetails([], round(HEAD_1, 1, artifact), { mergeState: "clean" });
  assert.deepEqual(run.drafts, []);
});

for (const status of ["fixed", "no-changes"]) {
  for (const [name, verification, expected] of [
    ["failed", { verification_passed: false }, "needs-session"],
    ["null", { verification_passed: null }, "unblocked"],
    ["omitted", {}, "unblocked"],
    ["passed", { verification_passed: true }, "unblocked"],
  ]) {
    test(`a thread-only ${status} result with verification ${name} is ${expected}`, async () => {
      const artifact = agentResult({
        status,
        summary: "Checked the threads.",
        resolved_threads: [{ id: "PRRT_1", reply: "Fixed" }],
        ...verification,
      });
      const comments = [];
      const { outputs, addedLabels } = await postWithDetails(
        comments,
        round(HEAD_1, 1, { ...artifact, RESOLVED_THREAD_COUNT: "1" }),
      );
      assert.equal(outputs["unblock-status"], expected);
      assert.deepEqual(addedLabels, expected === "needs-session" ? ["needs-session"] : []);
      assert.equal(
        comments[0].body.includes("verification_passed=false"),
        expected === "needs-session",
      );
    });
  }
}

test("escalation routing applies needs-session to mechanical/infra blockers and no label to an explicit agent needs-human", async () => {
  const cases = [
    [
      "restricted path rejection",
      () =>
        round(HEAD_1, 1, {
          ...agentResult({
            status: "fixed",
            summary: "Edited workflow",
            verification_passed: true,
          }),
          PATCH_NAME: "fix.patch",
          PUSHED: "false",
          PUSH_REJECTED_REASON: "restricted workflow path .github/workflows/ci.yml",
        }),
      "needs-session",
      "needs-session",
    ],
    [
      "unverified fix via push rejection",
      () =>
        round(HEAD_1, 1, {
          ...agentResult({ status: "fixed", summary: "Attempted fix", verification_passed: false }),
          PATCH_NAME: "fix.patch",
          PUSHED: "false",
          PUSH_REJECTED_REASON: "unverified fix: structured output verification_passed=false",
        }),
      "needs-session",
      "needs-session",
    ],
    [
      "unverified fix without patch",
      () =>
        round(HEAD_1, 1, {
          ...agentResult({
            status: "fixed",
            summary: "Unverified fix",
            verification_passed: false,
          }),
        }),
      "needs-session",
      "needs-session",
    ],
    [
      "max-turns without artifact",
      () => round(HEAD_1, 1, { FAILURE_CLASS: "max-turns", AGENT_OUTCOME: "failure" }),
      "needs-session",
      "needs-session",
    ],
    [
      "max-turns with artifact and no push",
      () =>
        round(HEAD_1, 1, {
          ...agentResult({ status: "no-changes", summary: "Ran out of turns" }),
          FAILURE_CLASS: "max-turns",
        }),
      "needs-session",
      "needs-session",
    ],
    [
      "mechanical round-cap exhaustion",
      () => escalation(HEAD_1),
      "escalate-max-rounds",
      "needs-session",
    ],
    [
      "agent explicit needs-session",
      () =>
        round(HEAD_1, 1, {
          ...agentResult({
            status: "needs-session",
            summary: "Missing local tool binary",
            escalation_reason: "biome unavailable",
          }),
        }),
      "needs-session",
      "needs-session",
    ],
    [
      "agent explicit needs-human",
      () =>
        round(HEAD_1, 1, {
          ...agentResult({
            status: "needs-human",
            summary: "Spec intent conflicts with existing contract",
            escalation_reason: "owner design decision required",
          }),
        }),
      "needs-human",
      "",
    ],
  ];

  for (const [name, buildEnv, expectedStatus, expectedLabel] of cases) {
    const comments = [];
    const result = await postWithDetails(comments, buildEnv());
    assert.equal(result.outputs["unblock-status"], expectedStatus, name);
    assert.equal(result.outputs["escalation-label"], expectedLabel, name);
    assert.deepEqual(result.addedLabels, expectedLabel ? [expectedLabel] : [], name);
  }

  const agentFailComments = [];
  const agentFailEnv = round(HEAD_1, 1, {
    AGENT_OUTCOME: "failure",
    FAILURE_CLASS: "shell-failed",
  });
  const firstFail = await postWithDetails(agentFailComments, agentFailEnv);
  assert.equal(firstFail.outputs["unblock-status"], "agent-failed");
  assert.deepEqual(firstFail.addedLabels, []);
  const secondFail = await postWithDetails(agentFailComments, agentFailEnv);
  assert.equal(secondFail.outputs["unblock-status"], "needs-session");
  assert.equal(secondFail.outputs["escalation-label"], "needs-session");
  assert.deepEqual(secondFail.addedLabels, ["needs-session"]);
});

test("publishUnblockUpdate skips stale escalation labels when PR is merged, head moved, or PR-head CI Status is green with no remaining blockers", async () => {
  const { publishUnblockUpdate } = await load("automation-unblock-ops.mjs");
  const greenCheckRuns = [
    { status: "completed", conclusion: "failure", completed_at: "2026-12-20T10:00:00Z" },
    { status: "completed", conclusion: "success", completed_at: "2026-12-20T10:05:00Z" },
  ];
  const openPr = (overrides = {}) => ({
    state: "open",
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    head: { sha: HEAD_1 },
    ...overrides,
  });
  const runCase = async ({
    pr,
    checkRuns = [],
    threads = [],
    hasNextPage = false,
    extraEnv = {},
  }) => {
    const addedLabels = [];
    const commentsPosted = [];
    const warnings = [];
    const outputs = {};
    await publishUnblockUpdate({
      github: {
        graphql: async () => ({
          repository: {
            pullRequest: { reviewThreads: { pageInfo: { hasNextPage }, nodes: threads } },
          },
        }),
        rest: {
          pulls: { get: async () => ({ data: pr }) },
          checks: { listForRef: async () => ({ data: { check_runs: checkRuns } }) },
          issues: {
            addLabels: async ({ labels }) => {
              addedLabels.push(...labels);
            },
            createComment: async ({ body }) => {
              commentsPosted.push(body);
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        warning: (msg) => warnings.push(msg),
        setOutput: (name, value) => {
          outputs[name] = value;
        },
      },
      env: {
        PR_NUMBER: "42",
        UNBLOCK_STATUS: "needs-session",
        UNBLOCK_SUMMARY: "Timed out",
        SHOULD_POST: "true",
        ESCALATION_LABEL: "needs-session",
        TARGET_HEAD_SHA: HEAD_1,
        ...extraEnv,
      },
    });
    return { addedLabels, commentsPosted, warnings, outputs };
  };

  const merged = await runCase({ pr: { state: "closed", merged: true, head: { sha: HEAD_1 } } });
  assert.deepEqual(merged.addedLabels, []);
  assert.deepEqual(merged.commentsPosted, []);
  assert.equal(merged.outputs["unblock-status"], "skipped");

  const movedHead = await runCase({ pr: { state: "open", merged: false, head: { sha: HEAD_2 } } });
  assert.deepEqual(movedHead.addedLabels, []);
  assert.equal(movedHead.outputs["unblock-status"], "skipped");

  const alreadyGreen = await runCase({
    pr: openPr(),
    checkRuns: greenCheckRuns,
    threads: [{ isResolved: true }],
  });
  assert.deepEqual(alreadyGreen.addedLabels, []);
  assert.equal(alreadyGreen.outputs["unblock-status"], "skipped");

  const stillBroken = await runCase({
    pr: openPr({ mergeable_state: "unstable" }),
    checkRuns: [
      { status: "completed", conclusion: "failure", completed_at: "2026-12-20T10:05:00Z" },
    ],
  });
  assert.deepEqual(stillBroken.addedLabels, ["needs-session"]);
  assert.equal(stillBroken.commentsPosted.length, 1);
  assert.equal(stillBroken.outputs["unblock-status"], "needs-session");

  const unresolvedThread = await runCase({
    pr: openPr({ mergeable_state: "blocked" }),
    checkRuns: greenCheckRuns,
    threads: [{ isResolved: false }],
  });
  assert.deepEqual(unresolvedThread.addedLabels, ["needs-session"]);
  assert.equal(unresolvedThread.outputs["unblock-status"], "needs-session");

  const mergeConflict = await runCase({
    pr: openPr({ mergeable: false, mergeable_state: "dirty" }),
    checkRuns: greenCheckRuns,
  });
  assert.deepEqual(mergeConflict.addedLabels, ["needs-session"]);
  assert.equal(mergeConflict.outputs["unblock-status"], "needs-session");

  const staleBaseConflict = await runCase({
    pr: openPr(),
    checkRuns: greenCheckRuns,
    extraEnv: { STALE_BASE_VERDICT: "escalate-conflict" },
  });
  assert.deepEqual(staleBaseConflict.addedLabels, ["needs-session"]);
  assert.equal(staleBaseConflict.outputs["unblock-status"], "needs-session");

  const mergeGroupFailure = await runCase({
    pr: openPr(),
    checkRuns: greenCheckRuns,
    extraEnv: { TRIGGER_EVENT: "merge_group", FAILED_HEAD_SHA: HEAD_2 },
  });
  assert.deepEqual(mergeGroupFailure.addedLabels, ["needs-session"]);
  assert.equal(mergeGroupFailure.outputs["unblock-status"], "needs-session");
});

test("unblock publication preserves an absent harness count and a measured zero", async () => {
  for (const count of ["", "0"]) {
    const { outputs } = await postWithDetails([], {
      HARNESS_PROBLEMS: count,
      HARNESS_PROBLEMS_JSON: "[]",
    });
    assert.equal(outputs["harness-problems"], count);
  }
});
