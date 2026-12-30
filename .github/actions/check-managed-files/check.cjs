"use strict";

const fs = require("node:fs");
const path = require("node:path");

const apiBudget = require("../report-api-budget/api-budget.cjs");
const { resolveMergeGroup, selectMode } = require("./merge-group.cjs");
const { writePullPaths } = require("./pull-files.cjs");
const { dependabotMode, verifySyncCommits } = require("./sync-commits.cjs");
const { checkoutSyncSource } = require("./sync-source.cjs");

function runSelectModeStep({ context, core, env = process.env }) {
  const { eventName, payload } = context;
  const pr = payload.pull_request ?? {};
  const mode = eventName === "merge_group" ? "merge-group" : selectMode(pr);
  const canListFiles =
    eventName === "pull_request" &&
    env.INPUT_REPOSITORY === env.GITHUB_REPOSITORY &&
    env.INPUT_BASE_REF === pr.base?.sha &&
    env.INPUT_HEAD_REF === pr.head?.sha;
  core.setOutput("mode", mode);
  core.setOutput("can-list-files", String(canListFiles));
  core.info(`managed-files-guard mode: ${mode}`);
}

async function runDependabotModeStep({ github, context, core, env = process.env }) {
  apiBudget.watch(github, env.BUDGET_TOKEN);
  const mode = await dependabotMode({
    github,
    core,
    owner: context.repo.owner,
    repo: context.repo.repo,
    pullNumber: context.payload.pull_request.number,
    headSha: env.HEAD_SHA,
  });
  core.setOutput("mode", mode);
  core.info(`managed-files-guard mode: ${mode}`);
  return mode;
}

async function runVerifySyncCommitsStep({ github, context, core, env = process.env }) {
  apiBudget.watch(github, env.BUDGET_TOKEN);
  await verifySyncCommits({
    github,
    core,
    owner: context.repo.owner,
    repo: context.repo.repo,
    pullNumber: context.payload.pull_request.number,
    headSha: env.HEAD_SHA,
  });
}

async function runCheckoutSyncSourceStep({ github, context, core, env = process.env }) {
  apiBudget.watch(github, env.BUDGET_TOKEN);
  await checkoutSyncSource({
    github,
    core,
    owner: context.repo.owner,
    repo: context.repo.repo,
    source: env.SYNC_SOURCE,
    baseRef: env.BASE_REF,
    workspace: env.GITHUB_WORKSPACE,
    standardsRoot: env.STANDARDS_ROOT,
  });
}

async function runWritePullPathsStep({ github, context, core, env = process.env }) {
  apiBudget.watch(github, env.BUDGET_TOKEN);
  const file = await writePullPaths({
    github,
    core,
    owner: context.repo.owner,
    repo: context.repo.repo,
    pullNumber: context.payload.pull_request.number,
    dir: fs.mkdtempSync(path.join(env.RUNNER_TEMP, "managed-files-guard-")),
  });
  core.setOutput("paths-file", file);
  return file;
}

async function runMergeGroupStep({ github, context, core, env = process.env }) {
  apiBudget.watch(github, env.BUDGET_TOKEN);
  const pathsDir = fs.mkdtempSync(path.join(env.RUNNER_TEMP, "managed-files-guard-"));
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
  runDependabotModeStep,
  runMergeGroupStep,
  runSelectModeStep,
  runCheckoutSyncSourceStep,
  runVerifySyncCommitsStep,
  runWritePullPathsStep,
};
