"use strict";

const assert = require("node:assert/strict");

const { DEPENDABOT_ID, WEB_FLOW_ID } = require("../actions/automerge-dependabot/gate.cjs");

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NAMES_STANDARDS = "standards_repository: melodic-software/standards\n";

const dependabotCommit = (sha = HEAD) => ({
  sha,
  author: { id: DEPENDABOT_ID },
  committer: { id: WEB_FLOW_ID },
  commit: { verification: { verified: true, reason: "valid" } },
});

const update = (
  dependencyName,
  updateType,
  packageEcosystem = "github_actions",
  versions = {},
) => ({
  dependencyName,
  updateType,
  packageEcosystem,
  prevVersion: "1.0.0",
  newVersion: "1.0.1",
  ...versions,
});

const updatesBody = (updates) =>
  updates
    .map((u) => `Updates \`${u?.dependencyName}\` from ${u?.prevVersion} to ${u?.newVersion}`)
    .join("\n");

function assertSkipped(result, reason) {
  assert.equal(result.armCalls.length, 0);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], reason);
}

module.exports = {
  BASE,
  DEPENDABOT_ID,
  HEAD,
  NAMES_STANDARDS,
  assertSkipped,
  dependabotCommit,
  update,
  updatesBody,
};
