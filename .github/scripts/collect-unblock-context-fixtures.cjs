"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { collectUnblockContext } = require("../actions/collect-unblock-context/collect.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const SHA_A = "a".repeat(40);

/** An open same-repository pull request as PR_UNBLOCK_CONTEXT_QUERY returns it. */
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

/** Runs collectUnblockContext on a pull request and returns the payload it writes. */
async function runCollect({ pullRequest, rest, env, outputs = {} }) {
  const payloadFile = path.join(makeTemporaryDirectory("collect-unblock-"), "eval.json");
  await collectUnblockContext({
    github: {
      graphql: async () => ({
        repository: { pullRequest: pullRequestNode(pullRequest) },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        ...rest,
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info: () => {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: { EVAL_PAYLOAD_FILE: payloadFile, STANDARDS_DIR, ...env },
  });
  return JSON.parse(fs.readFileSync(payloadFile, "utf8"));
}

module.exports = { SHA_A, pullRequestNode, runCollect };
