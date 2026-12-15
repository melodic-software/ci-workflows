"use strict";

const assert = require("node:assert/strict");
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
async function post(comments, env) {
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
  const runtime = {
    github: {
      paginate: async () => comments,
      rest: {
        issues: {
          listComments() {},
          addLabels: async () => {},
          createComment: async ({ body }) => {
            writes.push("create");
            comments.push({ id: comments.length + 1, user: LANES_BOT, body });
          },
          updateComment: async ({ comment_id, body }) => {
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
  await executeCommandAsync({
    command: "render-unblock-comment",
    workspaceDir: dir,
    payloadFile: files.COMMENT_PAYLOAD,
  });
  await publishUnblockUpdate({
    ...runtime,
    env: {
      PR_NUMBER: "7",
      SHOULD_POST: outputs["should-post"],
      EXISTING_COMMENT_ID: outputs["existing-comment-id"],
      COMMENT_OUT: files.COMMENT_OUT,
    },
  });
  return writes;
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
  round(sha, attempt, { PATCH_NAME: "fix.patch", PUSH_OUTCOME: "failure" });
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
