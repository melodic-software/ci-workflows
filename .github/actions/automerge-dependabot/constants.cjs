// @ts-check
"use strict";

const { DEPENDABOT_ID } = require("../../scripts/dependabot-policy/dependabot-policy-core.mjs");

const REVIEW_WORKFLOW_FILE = "on-pull-request-review.yml";
const DEPENDABOT_REVIEW_TITLE = "Dependabot review ";
const PULL_REQUEST_REVIEW_TITLE = "PR review ";
const MERGE_STRATEGIES = Object.freeze({
  MERGE_QUEUE: "merge-queue",
  DIRECT_SQUASH: "direct-squash",
});
const MERGE_OUTCOMES = Object.freeze({
  QUEUED: "queued",
  SKIPPED: "skipped",
  FAILED: "failed",
});
const CHECK_CONCLUSIONS = Object.freeze({
  SUCCESS: "success",
});
const GATE_STATES = Object.freeze({
  OPEN: "open",
  PASS: "pass",
  AI_REVIEW: "ai-review",
});
const GATE_REASONS = Object.freeze({
  NOT_DEPENDABOT: "the PR author is not Dependabot",
  NO_METADATA: "its head commit carries no readable Dependabot metadata",
  NO_FAILURE_REASON: "a merge check failed without a reason",
});

module.exports = {
  CHECK_CONCLUSIONS,
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  PULL_REQUEST_REVIEW_TITLE,
  GATE_REASONS,
  GATE_STATES,
  MERGE_OUTCOMES,
  MERGE_STRATEGIES,
  REVIEW_WORKFLOW_FILE,
};
