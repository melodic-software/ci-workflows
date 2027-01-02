"use strict";

const { run: reportFailure } = require("../report-failure-issue/report.cjs");
const { watch } = require("../report-api-budget/api-budget.cjs");

const WORDING = {
  run: "Reported by run",
  closes:
    "This issue closes itself when a run finds no such suppression and no unused `dead-suppressions-exclude` entry.",
  closed: "No such suppression and no unused `dead-suppressions-exclude` entry any more",
};

async function run({ github, context, core, env = process.env }) {
  watch(github, "github-token");
  return await reportFailure({
    github,
    context,
    core,
    wording: WORDING,
    env: {
      ISSUE_KEY: "Remove lint suppressions that hide no finding",
      ISSUE_MARKER: "dead-suppressions",
      FAILED: env.FOUND,
      ISSUE_SUMMARY:
        "Every lint suppression and every `dead-suppressions-exclude` entry has an effect.",
      ISSUE_MOTIVATION: "One without an effect can hide a later finding.",
      BODY: env.BODY,
      STANDARDS_DIR: env.STANDARDS_DIR,
    },
  });
}

module.exports = { run };
