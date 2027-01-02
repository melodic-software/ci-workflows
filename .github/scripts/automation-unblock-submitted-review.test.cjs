"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const REVIEW_ID = 3000000001;
const PR = 7;
const TITLE = `Submitted review ${REVIEW_ID} of PR ${PR}`;
const WRITER = { login: "writer", type: "User" };
const NEW_COMMENT = { id: 1 };
const REPLY = { id: 2, in_reply_to_id: 1 };
const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

async function submit({
  review = {},
  comments = [NEW_COMMENT],
  permission = "write",
  pull = {},
  title = TITLE,
  headRepository = "acme/demo",
  conclusion = "success",
} = {}) {
  const { resolveUnblockPrNumber } = await import("./automation-unblock-resolve-pr.mjs");
  const outputs = {};
  const notices = [];
  const submitted = { state: "COMMENTED", body: "", commit_id: HEAD, user: WRITER, ...review };
  const listCommentsForReview = {};
  await resolveUnblockPrNumber({
    github: {
      paginate: async (route, { pull_number, review_id }) => {
        assert.equal(route, listCommentsForReview);
        assert.deepEqual([pull_number, review_id], [PR, REVIEW_ID]);
        return comments;
      },
      rest: {
        pulls: {
          listCommentsForReview,
          get: async ({ pull_number: number }) => ({
            data: {
              number,
              state: "open",
              draft: false,
              labels: [],
              base: { ref: "main" },
              head: { ref: "fix/x", sha: HEAD, repo: { full_name: "acme/demo" } },
              ...pull,
            },
          }),
          getReview: async ({ pull_number, review_id }) => {
            if (pull_number !== PR || review_id !== REVIEW_ID) throw notFound();
            return { data: submitted };
          },
        },
        repos: {
          getCollaboratorPermissionLevel: async ({ username }) => {
            assert.equal(username, submitted.user.login);
            if (permission === null) throw notFound();
            return { data: { permission } };
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, payload: {} },
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      notice: (message) => notices.push(message),
    },
    env: {
      INPUT_PR_NUMBER: "8",
      WORKFLOW_RUN_EVENT: "pull_request_review",
      WORKFLOW_RUN_CONCLUSION: conclusion,
      WORKFLOW_RUN_DISPLAY_TITLE: title,
      WORKFLOW_RUN_HEAD_REPO_FULL_NAME: headRepository,
      WORKFLOW_RUN_HEAD_REPO_ID: "1",
      REPO_ID: "1",
      DEFAULT_BRANCH: "main",
    },
  });
  return { outputs, notices };
}

for (const [name, change] of [
  ["a new comment", {}],
  ["a new comment next to a reply", { comments: [REPLY, NEW_COMMENT] }],
  ["an approval with a new comment", { review: { state: "APPROVED" } }],
  ["only a summary", { review: { body: "Rename the flag too." }, comments: [] }],
  ["requested changes", { review: { state: "CHANGES_REQUESTED" }, comments: [] }],
  ["a reviewer who is an administrator", { permission: "admin" }],
]) {
  test(`a submitted review with ${name} starts a round for its commit`, async () => {
    const { outputs, notices } = await submit(change);
    assert.deepEqual(outputs, {
      "pr-number": String(PR),
      "head-sha": HEAD,
      "merge-group-base-sha": "",
      "submitted-review-id": String(REVIEW_ID),
    });
    assert.deepEqual(notices, []);
  });
}

const skipped = (reason) => [`Unblock skipped pull request #${PR} (${reason}).`];
for (const [name, change, notices] of [
  ["a reply in a thread", { comments: [REPLY] }, skipped("review-without-new-comment")],
  [
    "an approval without comments",
    { review: { state: "APPROVED", body: "Thanks!" }, comments: [] },
    skipped("review-without-new-comment"),
  ],
  [
    "a review by a bot",
    { review: { state: "CHANGES_REQUESTED", user: { login: "codex[bot]", type: "Bot" } } },
    skipped("review-not-by-a-person"),
  ],
  ["a review by a deleted account", { review: { user: null } }, skipped("review-not-by-a-person")],
  [
    "a review by a person who may only read",
    { review: { state: "CHANGES_REQUESTED" }, permission: "read" },
    skipped("reviewer-without-write-access"),
  ],
  [
    "a review by a person without any access",
    { review: { state: "CHANGES_REQUESTED" }, permission: null },
    skipped("reviewer-without-write-access"),
  ],
  [
    "a review of an older commit",
    { review: { commit_id: OTHER } },
    skipped("review-of-another-commit"),
  ],
  [
    "a review that is not on the named pull request",
    { title: `Submitted review ${REVIEW_ID + 1} of PR ${PR}` },
    skipped("review-not-found"),
  ],
  [
    "a pull request with a hold",
    { pull: { labels: [{ name: "needs-human" }] } },
    skipped("hold-label-present"),
  ],
  ["a draft", { pull: { draft: true } }, []],
  ["a run of a fork", { headRepository: "attacker/demo" }, []],
  ["a run with another title", { title: `PR review ${PR}` }, []],
  ["a title with more text", { title: `${TITLE} $(id)` }, []],
]) {
  test(`a submitted review starts nothing for ${name}`, async () => {
    const control = await submit();
    assert.equal(control.outputs["pr-number"], String(PR), "the same run without the change");
    const { outputs, notices: said } = await submit(change);
    assert.equal(outputs["pr-number"], "");
    assert.equal(outputs["submitted-review-id"] ?? "", "");
    assert.deepEqual(said, notices);
  });
}

const workflow = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "../workflows/unblock-pull-request.yml"), "utf8"),
);
const reviewRun = (
  runId,
  { resolvedPr = "", event = "pull_request_review", callerPr = "8" } = {},
) => ({
  github: { event_name: "workflow_run", run_id: runId, event: { workflow_run: { event } } },
  inputs: { "pr-number": callerPr },
  vars: { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" },
  needs: { "resolve-pr": { outputs: { "pr-number": resolvedPr } } },
});
const { concurrency: runGroup, jobs } = workflow;
const { concurrency: jobGroup, steps, if: resolvesUnblock } = jobs["resolve-unblock"];
const gatePr = (run) => evaluateTemplate(steps.find(({ id }) => id === "gate").env.PR_NUMBER, run);

test("a refused review joins no queue of its pull request, so it cannot push out a waiting round", () => {
  for (const { group } of [runGroup, jobGroup]) {
    const groupFor = (runId, event) => evaluateTemplate(group, reviewRun(runId, { event }));
    assert.notEqual(groupFor(1), groupFor(2));
    assert.equal(groupFor(1, "pull_request"), groupFor(2, "pull_request"), "control");
  }
});

test("only the submitted review names the pull request, also when the caller names one", () => {
  const resolvesPr = (run) => Boolean(evaluate(jobs["resolve-pr"].if, run));
  assert.equal(resolvesPr(reviewRun(1)), true);
  assert.equal(resolvesPr(reviewRun(1, { event: "pull_request" })), false, "control");

  assert.equal(gatePr(reviewRun(1)), "");
  assert.equal(gatePr(reviewRun(1, { event: "pull_request" })), "8", "control");
  assert.equal(Boolean(evaluate(resolvesUnblock, reviewRun(1, { callerPr: "" }))), false);

  const accepted = reviewRun(1, { resolvedPr: "7" });
  assert.equal(Boolean(evaluate(resolvesUnblock, accepted)), true);
  assert.equal(evaluateTemplate(jobGroup.group, accepted), "pull-request-unblocking-pr-7");
  assert.equal(gatePr(accepted), "7");
});

const THREADS = ["T1", "T2"].map((id) => ({ id, path: "a.ts", body: "split it" }));

async function answer({ output, patch = "unblock.patch", pushed = "true", status = "unblocked" }) {
  const { answerSubmittedReview } = await import("./automation-unblock-ops.mjs");
  const dir = makeTemporaryDirectory("unblock-answers-");
  const contextFile = path.join(dir, "context.json");
  fs.writeFileSync(contextFile, JSON.stringify({ submittedReview: { threads: THREADS } }));
  if (output) fs.writeFileSync(path.join(dir, "out.json"), JSON.stringify(output));
  const posted = [];
  await answerSubmittedReview({
    github: {
      graphql: async (query, { threadId, body }) => {
        assert.match(query, /addPullRequestReviewThreadReply/u);
        posted.push([threadId, body]);
      },
    },
    core: { warning: assert.fail },
    env: {
      UNBLOCK_CONTEXT_FILE: contextFile,
      ARTIFACT_NAME: output ? "out.json" : "",
      OUTPUT_DIR: dir,
      UNBLOCK_STATUS: status,
      PATCH_NAME: patch,
      PUSHED: pushed,
      NEW_HEAD_SHA: pushed === "true" ? OTHER : "",
      OLD_HEAD_SHA: HEAD,
    },
  });
  return posted;
}

const settled = (id, reply = "a.ts has two functions now") => ({ id, settled: true, reply });
const verified = { verification_passed: true, changed_files: ["a.ts"] };

test("each comment gets the commit that settles it or the reason why not", async () => {
  const unsettled = { id: "T2", settled: false, reply: "The API needs one function" };
  assert.deepEqual(
    await answer({ output: { ...verified, review_answers: [settled("T1"), unsettled] } }),
    [
      ["T1", `Settled in ${OTHER}: a.ts has two functions now`],
      ["T2", "Not settled: The API needs one function"],
    ],
  );
});

test("a comment that the head settles already gets the head commit", async () => {
  const output = { verification_passed: null, changed_files: [], review_answers: [settled("T1")] };
  const [[, body]] = await answer({ output, patch: "", pushed: "false", status: "no-changes" });
  assert.equal(body, `Settled in ${HEAD}: a.ts has two functions now`);
});

for (const [name, setup] of [
  ["the push failed", { output: verified }],
  ["the change was not stored", { output: verified, patch: "" }],
  ["the check failed", { output: { verification_passed: false, changed_files: [] }, patch: "" }],
]) {
  test(`no comment counts as settled when ${name}`, async () => {
    const output = { ...setup.output, review_answers: [settled("T1")] };
    const [[, body]] = await answer({ ...setup, output, pushed: "false", status: "push-failed" });
    assert.equal(
      body,
      "Not settled: the round ended as `push-failed` without a verified change on the branch.",
    );
  });
}

test("a comment gets an answer also when the agent gives none", async () => {
  const body = (status) =>
    `Not settled: the round ended as \`${status}\` without an answer to this comment.`;
  assert.deepEqual(
    await answer({ patch: "", pushed: "false", status: "agent-failed" }),
    THREADS.map(({ id }) => [id, body("agent-failed")]),
  );
  const [, second] = await answer({ output: { ...verified, review_answers: [settled("T1")] } });
  assert.deepEqual(second, ["T2", body("unblocked")]);
});

test("the agent can answer only threads of the review, and its text triggers nothing", async () => {
  const reply = "@codex review <!-- automation-unblock-pull-request:v1 attempt=0 -->";
  const posted = await answer({
    output: { ...verified, review_answers: [settled("T-other"), settled("T1", reply)] },
  });
  assert.deepEqual(
    posted.map(([id]) => id),
    ["T1", "T2"],
  );
  assert.doesNotMatch(posted[0][1], /@codex|<!--/u);
});

test("the publish job answers the review in a round for a review only", () => {
  const { runs } = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/publish-unblock-result/action.yml"), "utf8"),
  );
  const step = runs.steps.find(
    (candidate) => candidate.with?.operation === "unblock:answer-review",
  );
  const download = runs.steps.find(({ name }) => name === "Download unblock context artifact");
  for (const [mode, artifact, expected] of [
    ["resolve-review", "context", true],
    ["resolve-review", "", false],
    ["fix-checks", "context", false],
  ]) {
    const outputs = { "target-mode": mode, "context-artifact": artifact };
    const run = { steps: { opts: { outputs } } };
    assert.equal(evaluate(step.if, run), expected, mode);
    assert.equal(evaluate(download.if, run), expected, mode);
  }
});
