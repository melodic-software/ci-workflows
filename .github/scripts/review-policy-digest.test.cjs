"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { commitFiles, git } = require("./git-fixtures.cjs");
const { stageReviewContext } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

test("resolveIncrementalReviewState binds policy_digest to resolved stage configs, overrides, the staged prompts, and the staged policy files", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const tmp = makeTemporaryDirectory("inc-policy-binding-");
  const contextDir = path.join(tmp, "context");
  fs.mkdirSync(contextDir, { recursive: true });
  stageReviewContext(contextDir);
  fs.writeFileSync(
    path.join(contextDir, "partition-summary.json"),
    JSON.stringify({ tier: 1, partitions: [] }),
  );

  const runDigest = async (extraEnv = {}) => {
    const outputs = {};
    await resolveIncrementalReviewState({
      github: { rest: { actions: {} } },
      context: {
        repo: { owner: "acme", repo: "demo" },
        eventName: "pull_request",
      },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        info: () => {},
        warning: () => {},
      },
      env: {
        GITHUB_WORKSPACE: tmp,
        CONTEXT_DIR: contextDir,
        PR_NUMBER: "42",
        HEAD_SHA: "b".repeat(40),
        BASE_SHA: "a".repeat(40),
        MERGE_BASE: "a".repeat(40),
        BASE_REF: "main",
        CI_WORKFLOWS_SHA: "9".repeat(40),
        CODE_INCREMENTAL_CONFIG: JSON.stringify({ enabled: false }),
        SEC_INCREMENTAL_CONFIG: JSON.stringify({ enabled: false }),
        CODE_STAGE_CONFIG: JSON.stringify({
          model: "claude-opus-5-5",
          effort: "high",
          maxTurns: 25,
          prompt: "",
        }),
        SEC_STAGE_CONFIG: JSON.stringify({
          model: "claude-opus-5-5",
          effort: "high",
          maxTurns: 25,
          prompt: "",
        }),
        PARTITION_MATRIX: JSON.stringify({ partition: [] }),
        ...extraEnv,
      },
    });
    return outputs["policy-digest"];
  };

  const baseline = await runDigest();
  const changedModel = await runDigest({
    CODE_STAGE_CONFIG: JSON.stringify({
      model: "claude-sonnet-5-5",
      effort: "high",
      maxTurns: 25,
      prompt: "",
    }),
  });
  const changedOverride = await runDigest({ OVERRIDE_EFFORT: "xhigh" });

  assert.notEqual(baseline, changedModel);
  assert.notEqual(baseline, changedOverride);
  for (const stage of ["code-review", "security-review"]) {
    const file = path.join(contextDir, `review-prompt-${stage}.md`);
    fs.writeFileSync(file, "Review prompt v2 with stricter rule\n");
    assert.notEqual(await runDigest(), baseline, `the ${stage} prompt must change policy_digest`);
    fs.rmSync(file);
    await assert.rejects(runDigest(), /ENOENT/u, `a missing ${stage} prompt must stop the job`);
    stageReviewContext(contextDir);
  }

  for (const file of [
    "owner-threat-model.md",
    "policy-context.md",
    "org-review.md",
    "glossary.md",
  ]) {
    const unstaged = await runDigest();
    fs.writeFileSync(path.join(contextDir, file), "Rules v1\n", "utf8");
    const first = await runDigest();
    assert.notEqual(first, unstaged, `staging ${file} must change policy_digest`);
    assert.equal(await runDigest(), first, `an unchanged ${file} must keep policy_digest`);
    fs.writeFileSync(path.join(contextDir, file), "Rules v2\n", "utf8");
    assert.notEqual(await runDigest(), first, `a changed ${file} must change policy_digest`);
  }

  const resolveWf = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/_resolve-pr-context.yml"),
    "utf8",
  );
  assert.match(resolveWf, /code-stage-config/u);
  assert.match(resolveWf, /sec-stage-config/u);
  const incAction = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/resolve-incremental-review/action.yml"),
    "utf8",
  );
  assert.match(incAction, /CODE_STAGE_CONFIG:/u);
  assert.match(incAction, /SEC_STAGE_CONFIG:/u);
  assert.match(incAction, /OVERRIDE_MODEL:/u);
});

test("policy_digest follows the criteria files that the reviewer reads from the head commit", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const repoDir = makeTemporaryDirectory("inc-head-criteria-");
  const contextDir = makeTemporaryDirectory("inc-head-criteria-context-");
  stageReviewContext(contextDir);
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  const digestAt = async (files) => {
    const outputs = {};
    await resolveIncrementalReviewState({
      github: { rest: { actions: {} } },
      context: { repo: { owner: "acme", repo: "demo" }, eventName: "pull_request" },
      core: { setOutput: (key, value) => (outputs[key] = value) },
      env: {
        GITHUB_WORKSPACE: repoDir,
        CONTEXT_DIR: contextDir,
        PR_NUMBER: "42",
        HEAD_SHA: commitFiles(repoDir, files),
      },
    });
    return outputs["policy-digest"];
  };
  const first = await digestAt({ "AGENTS.md": "v1\n", "automation.json": "{}\n" });
  assert.equal(await digestAt({ "src/app.ts": "1\n" }), first);
  const agents = await digestAt({ "AGENTS.md": "v2\n" });
  assert.notEqual(agents, first);
  let previous = agents;
  for (const file of ["automation.json", "CLAUDE.md", ".claude/rules/x.md", "docs/AGENTS.md"]) {
    const digest = await digestAt({ [file]: "{}\n v2" });
    assert.notEqual(digest, previous, `a changed ${file} must change policy_digest`);
    previous = digest;
  }
});
