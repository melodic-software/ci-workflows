"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const loadPublish = () =>
  import(
    pathToFileURL(
      path.join(__dirname, "../actions/publish-work-result/publish.mjs"),
    ).href
  );

const core = { info() {}, warning() {}, setOutput() {} };
const context = { repo: { owner: "acme", repo: "demo" }, runId: 1 };
const failureComment = {
  body: "<!-- automation-work-failure class=infrastructure attempt=1 -->",
  user: { login: "github-actions[bot]", type: "Bot" },
};

/** An issue client whose `Work status` field holds `current` and offers `options`. */
const issueClient = ({
  current,
  options = [],
  write = async () => ({}),
  comments = [failureComment],
  posted = [],
}) => ({
  graphql: async (query) => {
    if (!query.startsWith("query")) return write();
    return {
      repository: {
        issue: {
          id: "I_1",
          issueFieldValues: {
            nodes: current
              ? [{ name: current, field: { name: "Work status" } }]
              : [],
          },
        },
        issueFields: {
          nodes: [
            {
              id: "F_1",
              name: "Work status",
              options: options.map((name) => ({ id: `O_${name}`, name })),
            },
          ],
        },
      },
    };
  },
  paginate: async () => comments,
  rest: {
    issues: {
      listComments() {},
      createComment: async ({ body }) => {
        posted.push(body);
        return { data: {} };
      },
    },
  },
});

const failingWrite = async () => {
  throw new Error("boom");
};

async function failedWorkAction(failureClass, client) {
  const { publishWork } = await loadPublish();
  const { issueAction } = await publishWork({
    github: issueClient(client),
    context,
    core,
    env: { SELECTED_ISSUE: "7", RESOLVE_FAILURE_CLASS: failureClass },
  });
  return issueAction;
}

async function publishResult(github, result, env = {}) {
  const { publishWork } = await loadPublish();
  const dir = makeTemporaryDirectory("work-result-");
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "body.md"), "Body");
  return publishWork({
    github,
    context,
    core,
    env: {
      SELECTED_ISSUE: "7",
      ARTIFACT_NAME: "result.json",
      OUTPUT_DIR: dir,
      NORMALIZED_BODY_FILE: path.join(dir, "body.md"),
      ...env,
    },
  });
}

test("a failed work run reports how its work-status escalation ended", async () => {
  const actions = [];
  for (const [failureClass, option] of [
    ["max-turns", "needs-spec"],
    ["infrastructure", "needs-owner-decision"],
  ]) {
    for (const client of [
      { options: [option] },
      { current: option },
      { options: [option], write: failingWrite },
      {},
    ]) {
      actions.push(await failedWorkAction(failureClass, client));
    }
  }
  assert.deepEqual(actions, [
    "escalated-needs-spec",
    "escalated-already-needs-spec",
    "escalated-work-status-error",
    "escalated-work-status-missing",
    "escalated-needs-owner-decision",
    "escalated-already-needs-owner-decision",
    "escalated-work-status-error",
    "escalated-work-status-missing",
  ]);
});

test("only the automation's own failure records count as earlier attempts", async () => {
  const action = await failedWorkAction("infrastructure", {
    options: ["needs-owner-decision"],
    comments: [{ ...failureComment, user: { login: "someone", type: "User" } }],
  });
  assert.equal(action, "recorded-failure-cooldown");
});

test("a held work result reports how its work-status escalation ended", async () => {
  const option = "needs-owner-decision";
  const actions = [];
  const posted = [];
  for (const client of [
    { options: [option] },
    { current: option },
    {},
    { options: [option], write: failingWrite, posted },
  ]) {
    const { issueAction } = await publishResult(issueClient(client), {
      status: "needs-human",
    });
    actions.push(issueAction);
  }
  assert.deepEqual(actions, [
    "escalated-needs-owner-decision",
    "escalated-already-needs-owner-decision",
    "escalated-work-status-missing",
    "escalated-work-status-error",
  ]);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /^Could not transition .* due to an API error\.$/mu);
});

test("a ready work result reuses the branch's open pull request", async () => {
  const heads = [];
  const created = [];
  const { prNumber, issueAction } = await publishResult(
    {
      rest: {
        pulls: {
          list: async ({ head, state }) => {
            heads.push([head, state]);
            return { data: [{ number: 5 }] };
          },
          create: async (request) => created.push(request),
        },
      },
    },
    { status: "ready", pr_title: "fix: x" },
    { PUSHED: "true", BRANCH: "work/7" },
  );
  assert.deepEqual(heads, [["acme:work/7", "open"]]);
  assert.deepEqual(created, []);
  assert.equal(prNumber, "5");
  assert.equal(issueAction, "pr-opened");
});
