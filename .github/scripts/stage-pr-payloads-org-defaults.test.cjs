"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const DEFAULTS_PATH = "standards/review/policy-defaults.md";
const POLICY_PATH = "docs/review/policy.md";
const SOURCE_CONTROL_PATH = "docs/conventions/source-control.yaml";
const OPT_IN = "standards_repository: melodic-software/standards\n";
const OPT_OUT = "standards_repository: none\n";
const TRUSTED = "Organization defaults from standards main.";
const PLANTED = "Planted by the pull request head.";
const REPO_POLICY = "Repository policy from main.";
const ORG_HEADING = `## Organization Policy Defaults (\`${DEFAULTS_PATH}\`)`;
const REPO_HEADING = `## Repository Review Policy (\`${POLICY_PATH}\`)`;
const UNREACHABLE = "file:///nonexistent-standards";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

function commitFiles(repo, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(repo, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "change");
  return git(repo, "rev-parse", "HEAD");
}

function repositoryWithPullRequest(baseFiles, headFiles = {}) {
  const directory = makeTemporaryDirectory("org-defaults-repository-");
  git(directory, "init", "--quiet", "--initial-branch=main");
  const base = commitFiles(directory, baseFiles);
  git(directory, "checkout", "--quiet", "-b", "pull-request");
  const head = commitFiles(directory, headFiles);
  return { directory, base, head, url: pathToFileURL(directory).href };
}

function standardsRepository(baseFiles = { [DEFAULTS_PATH]: TRUSTED }) {
  return repositoryWithPullRequest(baseFiles, { [DEFAULTS_PATH]: PLANTED });
}

function workspaceAtBase(target, originUrl) {
  const workspace = makeTemporaryDirectory("org-defaults-workspace-");
  git(workspace, "clone", "--quiet", target.url, ".");
  git(workspace, "checkout", "--quiet", "--detach", target.base);
  git(workspace, "remote", "set-url", "origin", originUrl);
  return workspace;
}

async function stagePolicyContext({
  target,
  standardsUrl,
  repository = "melodic-software/example",
  changedFiles = ["README.md"],
  baseRef = "main",
  originUrl = target.url,
}) {
  const { stageWorkflowPayload } = await import(
    pathToFileURL(path.join(__dirname, "stage-workflow-payload.mjs")).href
  );
  const temporary = makeTemporaryDirectory("org-defaults-runner-");
  const contextDir = path.join(temporary, "pr-context");
  const partitionDir = path.join(temporary, "pr-partitions", "01");
  fs.mkdirSync(contextDir);
  fs.mkdirSync(partitionDir, { recursive: true });
  const metaFile = path.join(temporary, "pr-meta.json");
  fs.writeFileSync(metaFile, JSON.stringify({ baseRef, baseSha: target.base }));
  const rawFile = path.join(temporary, "pr-raw.tsv");
  fs.writeFileSync(
    rawFile,
    changedFiles.map((file) => `:100644 100644 a b M\t${file}\n`).join(""),
  );
  const outputFile = path.join(temporary, "github-output");
  stageWorkflowPayload("owner-threat-model", {
    GITHUB_OUTPUT: outputFile,
    RUNNER_TEMP: temporary,
    GITHUB_REPOSITORY: repository,
    GITHUB_STEP_SUMMARY: "",
    GITHUB_WORKSPACE: workspaceAtBase(target, originUrl),
    STANDARDS_DIR: "",
    STANDARDS_REF: "",
    STANDARDS_URL: standardsUrl,
    META_FILE: metaFile,
    RAW_FILE: rawFile,
    HEAD_SHA: target.head,
    DEFAULT_BRANCH: "main",
    CONTEXT_DIR: contextDir,
    PARTITIONS_OUT_DIR: path.dirname(partitionDir),
  });
  const [context, partitions, partition] = [
    contextDir,
    path.dirname(partitionDir),
    partitionDir,
  ].map((dir) => fs.readFileSync(path.join(dir, "policy-context.md"), "utf8"));
  assert.equal(partitions, context);
  assert.equal(partition, context);
  return { context, output: fs.readFileSync(outputFile, "utf8") };
}

test("policy context starts with the organization defaults, then the repository policy", async () => {
  const { context } = await stagePolicyContext({
    target: repositoryWithPullRequest({
      [SOURCE_CONTROL_PATH]: OPT_IN,
      [POLICY_PATH]: REPO_POLICY,
    }),
    standardsUrl: standardsRepository().url,
  });
  assert.ok(
    context.endsWith(
      `\n\n${ORG_HEADING}\n\n${TRUSTED}\n\n${REPO_HEADING}\n\n${REPO_POLICY}\n`,
    ),
    context,
  );
});

test("a pull request head changes neither the organization defaults nor whether they apply", async () => {
  const { context, output } = await stagePolicyContext({
    target: repositoryWithPullRequest(
      { [SOURCE_CONTROL_PATH]: OPT_IN, [POLICY_PATH]: REPO_POLICY },
      {
        [DEFAULTS_PATH]: PLANTED,
        [POLICY_PATH]: PLANTED,
        [SOURCE_CONTROL_PATH]: OPT_OUT,
      },
    ),
    standardsUrl: standardsRepository().url,
    changedFiles: [DEFAULTS_PATH, POLICY_PATH, SOURCE_CONTROL_PATH],
  });
  assert.ok(context.includes(`${ORG_HEADING}\n\n${TRUSTED}\n`), context);
  assert.ok(context.includes(`${REPO_HEADING}\n\n${REPO_POLICY}\n`), context);
  assert.ok(!context.includes(PLANTED), context);
  assert.equal(output, "policy-self-edit=true\n");
});

test("a pull request in standards that edits the defaults is reviewed against standards main", async () => {
  const standards = standardsRepository();
  const { context, output } = await stagePolicyContext({
    target: standards,
    standardsUrl: standards.url,
    repository: "melodic-software/standards",
    changedFiles: [DEFAULTS_PATH],
  });
  assert.ok(context.includes(`${ORG_HEADING}\n\n${TRUSTED}\n`), context);
  assert.ok(!context.includes(PLANTED), context);
  assert.equal(output, "policy-self-edit=true\n");
});

test("a pull request against another branch gets the organization defaults and no repository policy", async () => {
  const { context } = await stagePolicyContext({
    target: repositoryWithPullRequest({ [POLICY_PATH]: REPO_POLICY }),
    standardsUrl: standardsRepository().url,
    baseRef: "feature",
  });
  assert.ok(context.includes(`${ORG_HEADING}\n\n${TRUSTED}\n`), context);
  assert.ok(!context.includes(REPO_POLICY), context);
});

for (const [situation, options] of [
  ["against main", {}],
  ["against another branch", { baseRef: "feature" }],
  ["while main cannot be fetched", { originUrl: UNREACHABLE }],
]) {
  test(`a pull request ${situation} follows the standards setting of its base commit`, async () => {
    for (const [repository, setting, usesStandards] of [
      ["melodic-software/example", OPT_OUT, false],
      ["melodic-software/example", OPT_IN, true],
      ["another-owner/example", OPT_OUT, false],
      ["another-owner/example", OPT_IN, true],
    ]) {
      const { context } = await stagePolicyContext({
        target: repositoryWithPullRequest(
          { [SOURCE_CONTROL_PATH]: setting },
          { [SOURCE_CONTROL_PATH]: usesStandards ? OPT_OUT : OPT_IN },
        ),
        standardsUrl: usesStandards ? standardsRepository().url : UNREACHABLE,
        repository,
        ...options,
      });
      assert.equal(
        context.includes(`${ORG_HEADING}\n\n${TRUSTED}\n`),
        usesStandards,
        `${repository} ${setting}`,
      );
    }
  });
}

test("a repository of another owner without a standards setting gets no organization defaults", async () => {
  const { context } = await stagePolicyContext({
    target: repositoryWithPullRequest({}),
    standardsUrl: UNREACHABLE,
    repository: "another-owner/example",
  });
  assert.ok(!context.includes(ORG_HEADING), context);
});

test("a failed standards download stops the review", async () => {
  await assert.rejects(
    stagePolicyContext({
      target: repositoryWithPullRequest({ [SOURCE_CONTROL_PATH]: OPT_IN }),
      standardsUrl: UNREACHABLE,
    }),
    /checkout\.sh/u,
  );
});

test("missing or empty organization defaults stop the review and name the fix", async () => {
  for (const baseFiles of [{}, { [DEFAULTS_PATH]: "\n" }]) {
    const standards = standardsRepository(baseFiles);
    await assert.rejects(
      stagePolicyContext({
        target: repositoryWithPullRequest({ [SOURCE_CONTROL_PATH]: OPT_IN }),
        standardsUrl: standards.url,
      }),
      (error) => {
        assert.ok(error.message.includes(standards.base), error.message);
        assert.ok(error.message.includes(DEFAULTS_PATH), error.message);
        assert.match(error.message, / Fix: .+ Not a fix: /u);
        return true;
      },
    );
  }
});

test("automation.json conventions.standardsRepository wins over legacy source-control.yaml for organization defaults", async () => {
  const automationOptIn = JSON.stringify({
    schemaVersion: 1,
    conventions: { standardsRepository: "melodic-software/standards" },
  });
  const automationOptOut = JSON.stringify({
    schemaVersion: 1,
    conventions: { standardsRepository: "none" },
  });

  const optedInResult = await stagePolicyContext({
    target: repositoryWithPullRequest({
      "automation.json": automationOptIn,
      [SOURCE_CONTROL_PATH]: OPT_OUT,
    }),
    standardsUrl: standardsRepository().url,
    repository: "another-owner/example",
  });
  assert.ok(
    optedInResult.context.includes(`${ORG_HEADING}\n\n${TRUSTED}\n`),
    optedInResult.context,
  );

  const optedOutResult = await stagePolicyContext({
    target: repositoryWithPullRequest({
      "automation.json": automationOptOut,
      [SOURCE_CONTROL_PATH]: OPT_IN,
    }),
    standardsUrl: UNREACHABLE,
    repository: "melodic-software/example",
  });
  assert.ok(
    !optedOutResult.context.includes(ORG_HEADING),
    optedOutResult.context,
  );

  const fallbackResult = await stagePolicyContext({
    target: repositoryWithPullRequest({
      "automation.json": JSON.stringify({ schemaVersion: 1 }),
      [SOURCE_CONTROL_PATH]: OPT_IN,
    }),
    standardsUrl: standardsRepository().url,
    repository: "another-owner/example",
  });
  assert.ok(
    fallbackResult.context.includes(`${ORG_HEADING}\n\n${TRUSTED}\n`),
    fallbackResult.context,
  );
});
