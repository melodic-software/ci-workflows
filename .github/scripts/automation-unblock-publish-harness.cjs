"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const load = (file) => import(pathToFileURL(path.join(__dirname, file)).href);

const HEAD_1 = "1".repeat(40);
const LANES_BOT = { type: "Bot", login: "melodic-automation-lanes[bot]" };
const roundMarker = (sha, attempt) =>
  `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${sha} attempt=${attempt} -->`;

async function postWithDetails(
  comments,
  env,
  { render = true, deleted, mergeState = "blocked" } = {},
) {
  const { stageUnblockPublish, publishUnblockUpdate } = await load("automation-unblock-ops.mjs");
  const { executeCommandAsync } = await load("../actions/run-automation-core/cli.ts");
  const dir = makeTemporaryDirectory("unblock-sticky-");
  const files = {
    COMMENT_PAYLOAD: path.join(dir, "comment.json"),
    COMMENT_OUT: path.join(dir, "comment.md"),
    SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
  };
  const outputs = {};
  const writes = [];
  const addedLabels = [];
  const drafts = [];
  const runtime = {
    github: {
      graphql: async (query, { pullRequestId }) => {
        if (query.includes("convertPullRequestToDraft")) drafts.push(pullRequestId);
        return {};
      },
      paginate: async () => comments,
      rest: {
        pulls: {
          get: async () => ({
            data: { state: "open", node_id: "PR_7", mergeable_state: mergeState },
          }),
        },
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
      ESCALATION_LABEL: outputs["escalation-label"],
      COMMENT_OUT: files.COMMENT_OUT,
      MARKER: outputs["round-marker"],
      PUSH_FAILURE_MARKER: outputs["push-failure-marker"],
      TARGET_MODE: env.TARGET_MODE,
    },
  });
  return { writes, outputs, addedLabels, drafts };
}

function agentResult(result) {
  const folder = makeTemporaryDirectory("unblock-result-");
  fs.writeFileSync(path.join(folder, "result.json"), JSON.stringify(result));
  return { ARTIFACT_NAME: "result.json", OUTPUT_DIR: folder };
}

const round = (sha, attempt, env) => ({
  ELIGIBLE: "true",
  EVAL_STATUS: "eligible",
  ROUND: String(attempt),
  MARKER: roundMarker(sha, attempt),
  OLD_HEAD_SHA: sha,
  ...env,
});

module.exports = { agentResult, HEAD_1, LANES_BOT, load, postWithDetails, round, roundMarker };
