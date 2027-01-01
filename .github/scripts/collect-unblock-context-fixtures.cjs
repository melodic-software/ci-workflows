"use strict";

const { withReviewStatuses } = require("../actions/_review-verdict/review-status-fixture.mjs");
const fs = require("node:fs");
const path = require("node:path");

const { collectUnblockContext } = require("../actions/collect-unblock-context/collect.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const SHA_A = "a".repeat(40);

function pullRequestNode(overrides) {
  return {
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    headRefOid: SHA_A,
    headRefName: "feat/demo",
    baseRefName: "main",
    headRepository: { nameWithOwner: "acme/demo" },
    baseRepository: { nameWithOwner: "acme/demo" },
    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
    commits: { nodes: [] },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...overrides,
  };
}

async function runCollect({ pullRequest, rest, env, statuses = [] }) {
  const payloadFile = path.join(makeTemporaryDirectory("collect-unblock-"), "eval.json");
  await collectUnblockContext({
    github: {
      request: withReviewStatuses(() => statuses),
      graphql: async () => ({ repository: { pullRequest: pullRequestNode(pullRequest) } }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        ...rest,
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { info: () => {}, setOutput: () => {} },
    env: { EVAL_PAYLOAD_FILE: payloadFile, STANDARDS_DIR, ...env },
  });
  return JSON.parse(fs.readFileSync(payloadFile, "utf8"));
}

module.exports = { SHA_A, pullRequestNode, runCollect };
