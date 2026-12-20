"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const load = (file) => import(pathToFileURL(path.join(__dirname, file)).href);

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const LANES_BOT = { type: "Bot", login: "melodic-automation-lanes[bot]" };
const roundMarker = (sha, attempt) =>
  `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${sha} attempt=${attempt} -->`;

/** One run's comment, staged, rendered and posted by the real steps. */
async function postWithDetails(comments, env, { render = true, deleted } = {}) {
  const { stageUnblockPublish, publishUnblockUpdate } = await load(
    "automation-unblock-ops.mjs",
  );
  const { executeCommandAsync } = await load(
    "../actions/run-automation-core/cli.ts",
  );
  const dir = makeTemporaryDirectory("unblock-sticky-");
  const files = {
    COMMENT_PAYLOAD: path.join(dir, "comment.json"),
    COMMENT_OUT: path.join(dir, "comment.md"),
    SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
  };
  const outputs = {};
  const writes = [];
  const addedLabels = [];
  const runtime = {
    github: {
      paginate: async () => comments,
      rest: {
        issues: {
          listComments() {},
          addLabels: async ({ labels }) => {
            addedLabels.push(...labels);
          },
          createComment: async ({ body }) => {
            writes.push("create");
            comments.push({ id: comments.length + 1, user: LANES_BOT, body });
          },
          updateComment: async ({ comment_id, body }) => {
            if (comment_id === deleted) {
              throw Object.assign(new Error("Not Found"), { status: 404 });
            }
            writes.push(`update ${comment_id}`);
            comments.find(({ id }) => id === comment_id).body = body;
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
  };
  await stageUnblockPublish({
    ...runtime,
    env: { PR_NUMBER: "7", MAX_ROUNDS: "3", ...files, ...env },
  });
  if (render) {
    await executeCommandAsync({
      command: "render-unblock-comment",
      workspaceDir: dir,
      payloadFile: files.COMMENT_PAYLOAD,
    });
  }
  await publishUnblockUpdate({
    ...runtime,
    env: {
      PR_NUMBER: "7",
      UNBLOCK_STATUS: outputs["unblock-status"],
      SHOULD_POST: outputs["should-post"],
      EXISTING_COMMENT_ID: outputs["existing-comment-id"],
      NEEDS_HUMAN_LABEL: outputs["needs-human-label"],
      ESCALATION_LABEL: outputs["escalation-label"],
      COMMENT_OUT: files.COMMENT_OUT,
      MARKER: outputs["round-marker"],
      PUSH_FAILURE_MARKER: outputs["push-failure-marker"],
    },
  });
  return { writes, outputs, addedLabels };
}

async function post(comments, env, opts) {
  return (await postWithDetails(comments, env, opts)).writes;
}

function agentResult(result) {
  const folder = makeTemporaryDirectory("unblock-result-");
  fs.writeFileSync(path.join(folder, "result.json"), JSON.stringify(result));
  return { file: "result.json", folder };
}

const round = (sha, attempt, env) => ({
  ELIGIBLE: "true",
  EVAL_STATUS: "eligible",
  ROUND: String(attempt),
  MARKER: roundMarker(sha, attempt),
  OLD_HEAD_SHA: sha,
  ...env,
});
const pushed = (sha, attempt) => round(sha, attempt, { PUSHED: "true" });
const failedPush = (sha, attempt) =>
  round(sha, attempt, { PATCH_NAME: "fix.patch" });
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
  const { attempt, sha } = parseLatestUnblockMarker(
    comments.map(({ body }) => body),
  );
  return {
    attempt,
    sha,
    failures: [HEAD_1, HEAD_2].map((head) =>
      countPushFailuresForHead(comments, head),
    ),
  };
}

test("a second round updates the comment the first one wrote", async () => {
  const comments = [];
  assert.deepEqual(await post(comments, pushed(HEAD_1, 1)), ["create"]);
  assert.deepEqual(await post(comments, pushed(HEAD_2, 2)), ["update 1"]);
  assert.deepEqual(await recorded(comments), {
    attempt: 2,
    sha: HEAD_2,
    failures: [0, 0],
  });
});

for (const [name, env, failures] of [
  ["a failed push", failedPush(HEAD_2, 2), [0, 1]],
  ["an escalation", escalation(HEAD_2), [0, 0]],
]) {
  test(`${name} keeps the recorded round`, async () => {
    const comments = [];
    await post(comments, pushed(HEAD_1, 1));
    assert.deepEqual(await post(comments, env), ["update 1"]);
    assert.deepEqual(await recorded(comments), {
      attempt: 1,
      sha: HEAD_1,
      failures,
    });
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
  assert.deepEqual(
    await post(comments, failedPush(HEAD_2, 2), { render: false }),
    ["create"],
  );
  assert.equal(comments[0].body, body);
  assert.deepEqual(await recorded(comments), {
    attempt: 1,
    sha: HEAD_1,
    failures: [0, 1],
  });
});

test("a comment deleted during the run is written again", async () => {
  const comments = [];
  await post(comments, pushed(HEAD_1, 1));
  assert.deepEqual(await post(comments, pushed(HEAD_2, 2), { deleted: 1 }), [
    "create",
  ]);
});

test("one of our comments that only quotes the marker is left alone", async () => {
  const body = "Look for `<!-- automation-unblock-pull-request -->` first.";
  const comments = [{ id: 1, user: LANES_BOT, body }];
  assert.deepEqual(await post(comments, pushed(HEAD_1, 1)), ["create"]);
  assert.equal(comments[0].body, body);
});

test("a round that needs a person is recorded even when its job failed", async () => {
  const comments = [];
  const { file, folder } = agentResult({
    status: "needs-human",
    resolved_threads: [{ id: "PRRT_1", reply: "Fixed" }],
  });
  await post(
    comments,
    round(HEAD_1, 1, {
      ARTIFACT_NAME: file,
      OUTPUT_DIR: folder,
      CLOSING_FAILED: "true",
    }),
  );
  assert.equal((await recorded(comments)).attempt, 1);
});

test("a round that could not close its threads is tried once more", async () => {
  const comments = [];
  const { file, folder } = agentResult({
    status: "no-changes",
    resolved_threads: [{ id: "PRRT_1", reply: "Fixed" }],
  });
  const run = {
    ...round(HEAD_1, 1, { CLOSING_FAILED: "true" }),
    ARTIFACT_NAME: file,
    OUTPUT_DIR: folder,
  };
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
  assert.equal(second.outputs["needs-human-label"], "false");
  assert.equal(second.outputs["escalation-label"], "needs-session");
});

test("escalation routing applies needs-session to mechanical/infra blockers and needs-human only on explicit agent needs-human", async () => {
  const cases = [
    [
      "restricted path rejection",
      () => {
        const { file, folder } = agentResult({
          status: "fixed",
          summary: "Edited workflow",
          verification_passed: true,
        });
        return round(HEAD_1, 1, {
          ARTIFACT_NAME: file,
          OUTPUT_DIR: folder,
          PATCH_NAME: "fix.patch",
          PUSHED: "false",
          PUSH_REJECTED_REASON:
            "restricted workflow path .github/workflows/ci.yml",
        });
      },
      "needs-session",
      "needs-session",
    ],
    [
      "unverified fix via push rejection",
      () => {
        const { file, folder } = agentResult({
          status: "fixed",
          summary: "Attempted fix",
          verification_passed: false,
        });
        return round(HEAD_1, 1, {
          ARTIFACT_NAME: file,
          OUTPUT_DIR: folder,
          PATCH_NAME: "fix.patch",
          PUSHED: "false",
          PUSH_REJECTED_REASON:
            "unverified fix: structured output verification_passed=false",
        });
      },
      "needs-session",
      "needs-session",
    ],
    [
      "unverified fix without patch",
      () => {
        const { file, folder } = agentResult({
          status: "fixed",
          summary: "Unverified fix",
          verification_passed: false,
        });
        return round(HEAD_1, 1, {
          ARTIFACT_NAME: file,
          OUTPUT_DIR: folder,
        });
      },
      "needs-session",
      "needs-session",
    ],
    [
      "max-turns without artifact",
      () =>
        round(HEAD_1, 1, {
          FAILURE_CLASS: "max-turns",
          AGENT_OUTCOME: "failure",
        }),
      "needs-session",
      "needs-session",
    ],
    [
      "max-turns with artifact and no push",
      () => {
        const { file, folder } = agentResult({
          status: "no-changes",
          summary: "Ran out of turns",
        });
        return round(HEAD_1, 1, {
          ARTIFACT_NAME: file,
          OUTPUT_DIR: folder,
          FAILURE_CLASS: "max-turns",
        });
      },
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
      () => {
        const { file, folder } = agentResult({
          status: "needs-session",
          summary: "Missing local tool binary",
          escalation_reason: "biome unavailable",
        });
        return round(HEAD_1, 1, {
          ARTIFACT_NAME: file,
          OUTPUT_DIR: folder,
        });
      },
      "needs-session",
      "needs-session",
    ],
    [
      "agent explicit needs-human",
      () => {
        const { file, folder } = agentResult({
          status: "needs-human",
          summary: "Spec intent conflicts with existing contract",
          escalation_reason: "owner design decision required",
        });
        return round(HEAD_1, 1, {
          ARTIFACT_NAME: file,
          OUTPUT_DIR: folder,
        });
      },
      "needs-human",
      "needs-human",
    ],
  ];

  for (const [name, buildEnv, expectedStatus, expectedLabel] of cases) {
    const comments = [];
    const result = await postWithDetails(comments, buildEnv());
    assert.equal(result.outputs["unblock-status"], expectedStatus, name);
    assert.equal(result.outputs["escalation-label"], expectedLabel, name);
    assert.equal(
      result.outputs["needs-human-label"],
      String(expectedLabel === "needs-human"),
      name,
    );
    assert.deepEqual(result.addedLabels, [expectedLabel], name);
  }

  const agentFailComments = [];
  const agentFailEnv = round(HEAD_1, 1, {
    AGENT_OUTCOME: "failure",
    FAILURE_CLASS: "infra",
  });
  const firstFail = await postWithDetails(agentFailComments, agentFailEnv);
  assert.equal(firstFail.outputs["unblock-status"], "agent-failed");
  assert.deepEqual(firstFail.addedLabels, []);
  const secondFail = await postWithDetails(agentFailComments, agentFailEnv);
  assert.equal(secondFail.outputs["unblock-status"], "needs-session");
  assert.equal(secondFail.outputs["escalation-label"], "needs-session");
  assert.equal(secondFail.outputs["needs-human-label"], "false");
  assert.deepEqual(secondFail.addedLabels, ["needs-session"]);
});

test("publishUnblockUpdate skips stale escalation labels when PR is merged, head moved, or PR-head CI Status is green with no remaining blockers", async () => {
  const { publishUnblockUpdate } = await load("automation-unblock-ops.mjs");
  const greenCheckRuns = [
    {
      status: "completed",
      conclusion: "failure",
      completed_at: "2026-12-20T10:00:00Z",
    },
    {
      status: "completed",
      conclusion: "success",
      completed_at: "2026-12-20T10:05:00Z",
    },
  ];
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
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage },
                nodes: threads,
              },
            },
          },
        }),
        rest: {
          pulls: {
            get: async () => ({ data: pr }),
          },
          checks: {
            listForRef: async () => ({ data: { check_runs: checkRuns } }),
          },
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

  const merged = await runCase({
    pr: { state: "closed", merged: true, head: { sha: HEAD_1 } },
  });
  assert.deepEqual(merged.addedLabels, []);
  assert.deepEqual(merged.commentsPosted, []);
  assert.equal(merged.outputs["unblock-status"], "skipped");

  const movedHead = await runCase({
    pr: { state: "open", merged: false, head: { sha: HEAD_2 } },
  });
  assert.deepEqual(movedHead.addedLabels, []);
  assert.equal(movedHead.outputs["unblock-status"], "skipped");

  const alreadyGreen = await runCase({
    pr: {
      state: "open",
      merged: false,
      mergeable: true,
      mergeable_state: "clean",
      head: { sha: HEAD_1 },
    },
    checkRuns: greenCheckRuns,
    threads: [{ isResolved: true }],
  });
  assert.deepEqual(alreadyGreen.addedLabels, []);
  assert.equal(alreadyGreen.outputs["unblock-status"], "skipped");

  const stillBroken = await runCase({
    pr: {
      state: "open",
      merged: false,
      mergeable: true,
      mergeable_state: "unstable",
      head: { sha: HEAD_1 },
    },
    checkRuns: [
      {
        status: "completed",
        conclusion: "failure",
        completed_at: "2026-12-20T10:05:00Z",
      },
    ],
  });
  assert.deepEqual(stillBroken.addedLabels, ["needs-session"]);
  assert.equal(stillBroken.commentsPosted.length, 1);
  assert.equal(stillBroken.outputs["unblock-status"], "needs-session");

  const unresolvedThread = await runCase({
    pr: {
      state: "open",
      merged: false,
      mergeable: true,
      mergeable_state: "blocked",
      head: { sha: HEAD_1 },
    },
    checkRuns: greenCheckRuns,
    threads: [{ isResolved: false }],
  });
  assert.deepEqual(unresolvedThread.addedLabels, ["needs-session"]);
  assert.equal(unresolvedThread.outputs["unblock-status"], "needs-session");

  const mergeConflict = await runCase({
    pr: {
      state: "open",
      merged: false,
      mergeable: false,
      mergeable_state: "dirty",
      head: { sha: HEAD_1 },
    },
    checkRuns: greenCheckRuns,
  });
  assert.deepEqual(mergeConflict.addedLabels, ["needs-session"]);
  assert.equal(mergeConflict.outputs["unblock-status"], "needs-session");

  const staleBaseConflict = await runCase({
    pr: {
      state: "open",
      merged: false,
      mergeable: true,
      mergeable_state: "clean",
      head: { sha: HEAD_1 },
    },
    checkRuns: greenCheckRuns,
    extraEnv: { STALE_BASE_VERDICT: "escalate-conflict" },
  });
  assert.deepEqual(staleBaseConflict.addedLabels, ["needs-session"]);
  assert.equal(staleBaseConflict.outputs["unblock-status"], "needs-session");

  const mergeGroupFailure = await runCase({
    pr: {
      state: "open",
      merged: false,
      mergeable: true,
      mergeable_state: "clean",
      head: { sha: HEAD_1 },
    },
    checkRuns: greenCheckRuns,
    extraEnv: { TRIGGER_EVENT: "merge_group", FAILED_HEAD_SHA: HEAD_2 },
  });
  assert.deepEqual(mergeGroupFailure.addedLabels, ["needs-session"]);
  assert.equal(mergeGroupFailure.outputs["unblock-status"], "needs-session");
});
