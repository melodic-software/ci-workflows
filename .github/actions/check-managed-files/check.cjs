"use strict";

const fs = require("node:fs");
const path = require("node:path");

const apiBudget = require("../report-api-budget/api-budget.cjs");
const { resolveMergeGroup } = require("./merge-group.cjs");

async function runMergeGroupStep({ github, context, core, env = process.env }) {
  apiBudget.watch(github, env.BUDGET_TOKEN);
  const pathsDir = fs.mkdtempSync(
    path.join(env.RUNNER_TEMP, "managed-files-guard-"),
  );
  const mode = await resolveMergeGroup({
    github,
    core,
    owner: context.repo.owner,
    repo: context.repo.repo,
    headRef: env.QUEUE_HEAD_REF,
    baseRef: env.QUEUE_BASE_REF,
    baseSha: env.QUEUE_BASE_SHA,
    headSha: env.QUEUE_HEAD_SHA,
    workspace: env.GITHUB_WORKSPACE,
    pathsDir,
  });
  if (mode) {
    core.setOutput("mode", mode);
    core.setOutput("paths-dir", pathsDir);
    core.info(`managed-files-guard merge-group mode: ${mode}`);
  }
  return { mode, pathsDir };
}

module.exports = {
  runMergeGroupStep,
};
