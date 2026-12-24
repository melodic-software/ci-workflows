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
      BODY: env.BODY,
    },
  });
}

module.exports = { run };
