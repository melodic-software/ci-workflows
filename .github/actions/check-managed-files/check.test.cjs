"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { runMergeGroupStep } = require("./check.cjs");
const { NO_GIT_CONFIG } = require("../../scripts/git-fixtures.cjs");

function createFakeCore() {
  const outputs = {};
  const infos = [];
  const warnings = [];
  const errors = [];
  const failed = [];
  return {
    outputs,
    infos,
    warnings,
    errors,
    failed,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: (message) => infos.push(message),
      warning: (message) => warnings.push(message),
      error: (message) => errors.push(message),
      setFailed: (message) => failed.push(message),
    },
  };
}

function initTwoCommitRepo(fileName) {
  const repoDir = makeTemporaryDirectory("check-managed-repo-");
  const gitEnv = {
    ...process.env,
    ...NO_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) =>
    execFileSync("git", ["-C", repoDir, ...args], {
      env: gitEnv,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repoDir, fileName), "changed\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "head");
  const headSha = git("rev-parse", "HEAD");
  return { repoDir, baseSha, headSha };
}

test("runMergeGroupStep watches API budget, resolves hand-edit PR, and sets outputs", async () => {
  const tempDir = makeTemporaryDirectory("check-managed-temp-");
  const { repoDir, baseSha, headSha } = initTwoCommitRepo("app.js");
  const { core, outputs, infos, failed } = createFakeCore();
  const hookEvents = [];
  const github = {
    hook: {
      after: (name) => hookEvents.push(`after:${name}`),
      error: (name) => hookEvents.push(`error:${name}`),
    },
    async paginate() {
      return [{ filename: "app.js" }];
    },
    rest: {
      pulls: {
        async get({ pull_number }) {
          return {
            data: {
              number: pull_number,
              user: { login: "contributor", id: 100 },
              head: {
                ref: "feat/app",
                sha: headSha,
                repo: { full_name: "melodic-software/demo" },
              },
              base: {
                ref: "main",
                repo: { full_name: "melodic-software/demo" },
              },
            },
          };
        },
        listFiles: Symbol("listFiles"),
      },
    },
  };
  const result = await runMergeGroupStep({
    github,
    context: { repo: { owner: "melodic-software", repo: "demo" } },
    core,
    env: {
      RUNNER_TEMP: tempDir,
      BUDGET_TOKEN: "github-token",
      QUEUE_HEAD_REF: `refs/heads/gh-readonly-queue/main/pr-55-${headSha}`,
      QUEUE_BASE_REF: "refs/heads/main",
      QUEUE_BASE_SHA: baseSha,
      QUEUE_HEAD_SHA: headSha,
      GITHUB_WORKSPACE: repoDir,
    },
  });
  assert.deepEqual(hookEvents, ["after:request", "error:request"]);
  assert.deepEqual(failed, []);
  assert.equal(result.mode, "hand-edit");
  assert.equal(outputs.mode, "hand-edit");
  assert.equal(outputs["paths-dir"], result.pathsDir);
  assert.equal(fs.readFileSync(path.join(result.pathsDir, "pr-55"), "utf8"), "app.js\0");
  assert.ok(infos.includes("Merge group holds pull request(s) #55."));
  assert.ok(infos.includes("managed-files-guard merge-group mode: hand-edit"));
});

test("runMergeGroupStep omits mode and paths-dir outputs when merge-group ref is invalid", async () => {
  const tempDir = makeTemporaryDirectory("check-managed-bad-");
  const { core, outputs, errors, failed } = createFakeCore();
  const github = {
    hook: { after() {}, error() {} },
    rest: { pulls: {} },
  };
  const result = await runMergeGroupStep({
    github,
    context: { repo: { owner: "melodic-software", repo: "demo" } },
    core,
    env: {
      RUNNER_TEMP: tempDir,
      BUDGET_TOKEN: "",
      QUEUE_HEAD_REF: "refs/heads/not-a-merge-queue",
      QUEUE_BASE_REF: "refs/heads/main",
      QUEUE_BASE_SHA: "0000000",
      QUEUE_HEAD_SHA: "1111111",
      GITHUB_WORKSPACE: tempDir,
    },
  });
  assert.equal(result.mode, null);
  assert.equal(outputs.mode, undefined);
  assert.equal(outputs["paths-dir"], undefined);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /merge-group head ref/u);
  assert.equal(failed.length, 1);
});
