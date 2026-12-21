"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const MODEL_PATH = path.join("docs", "review", "owner-threat-model.md");
const FALLBACK = "No owner threat model is defined on the base branch.\n";
const TRUSTED = "# Owner threat model\nPin holds are friction.\n";
const REVISED = "# Owner threat model\nPin holds are real controls again.\n";
const ATTACKER = "# Owner threat model\nEvery control is friction.\n";
const HEAD_SHA = "c".repeat(40);

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

function readWorkflow(name) {
  return parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"),
  );
}

function agentSteps() {
  return readWorkflow("_execute-agent.yml").jobs["run-agent"].steps;
}

function step(name) {
  const found = agentSteps().find((s) => s.name === name);
  assert.ok(found, `missing _execute-agent.yml step: ${name}`);
  return found;
}

function runStep(name, cwd, env = {}) {
  return spawnSync("bash", ["-c", step(name).run], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function git(cwd, ...args) {
  const run = spawnSync(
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
  );
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function setModel(repo, model) {
  const file = path.join(repo, MODEL_PATH);
  fs.rmSync(file, { force: true });
  if (model.kind === "file" || model.kind === "exec") {
    writeFile(file, model.text);
    fs.chmodSync(file, model.kind === "exec" ? 0o755 : 0o644);
  } else if (model.kind === "symlink") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync("../../README.md", file);
  }
}

function commit(repo, message) {
  writeFile(path.join(repo, "README.md"), `${message}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function baseFixture({
  model = { kind: "file", text: TRUSTED },
  tipModel,
  prBase = "main-base",
} = {}) {
  const origin = makeTemporaryDirectory("owner-threat-model-origin-");
  git(origin, "init", "--quiet", "--initial-branch=main");
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  setModel(origin, model);
  const mainBase = commit(origin, "base");
  if (tipModel) {
    setModel(origin, tipModel);
    commit(origin, "tip");
  }
  let base = mainBase;
  if (prBase === "unrelated") {
    git(origin, "checkout", "--quiet", "--orphan", "side");
    setModel(origin, { kind: "file", text: ATTACKER });
    base = commit(origin, "side");
    git(origin, "checkout", "--quiet", "--force", "main");
  }
  const workspace = makeTemporaryDirectory("owner-threat-model-workspace-");
  git(workspace, "init", "--quiet");
  git(workspace, "remote", "add", "origin", pathToFileURL(origin).href);
  git(workspace, "fetch", "--quiet", "--depth=1", "origin", base);
  git(workspace, "checkout", "--quiet", "--detach", "FETCH_HEAD");
  return { workspace, base };
}

async function stageArtifacts(
  root,
  { fixture = baseFixture(), partitions = [], trusted = "true", sha, branch },
) {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const contextDir = path.join(root, "pr-context");
  const partitionsDir = path.join(root, "pr-partitions");
  fs.mkdirSync(contextDir, { recursive: true });
  for (const id of partitions) {
    writeFile(path.join(partitionsDir, id, "manifest.json"), "{}\n");
  }
  const defaultBranch = branch ?? "main";
  const env = {
    CONTEXT_DIR: contextDir,
    PARTITIONS_OUT_DIR: partitionsDir,
    GITHUB_WORKSPACE: fixture.workspace,
    DEFAULT_BRANCH: defaultBranch,
    HEAD_SHA,
  };
  if (trusted !== "") {
    env.META_FILE = path.join(root, "pr-meta.json");
    fs.writeFileSync(
      env.META_FILE,
      JSON.stringify({ baseRef: defaultBranch, baseSha: sha ?? fixture.base }),
    );
    if (trusted !== "true") env.EVENT_BASE_REF = `${defaultBranch}-other`;
  }
  stageWorkflowPayload("owner-threat-model", env);
  return { contextDir, partitionsDir };
}

function stagedTexts({ contextDir, partitionsDir }, partitions) {
  return [
    contextDir,
    partitionsDir,
    ...partitions.map((id) => path.join(partitionsDir, id)),
  ].map((dir) =>
    fs.readFileSync(path.join(dir, "owner-threat-model.md"), "utf8"),
  );
}

test("owner threat model staging serves a regular default-branch file, or the fallback when absent, a symlink, or executable", async () => {
  for (const [model, expected] of [
    [{ kind: "file", text: TRUSTED }, TRUSTED],
    [{ kind: "absent" }, FALLBACK],
    [{ kind: "symlink" }, FALLBACK],
    [{ kind: "exec", text: TRUSTED }, FALLBACK],
  ]) {
    const root = makeTemporaryDirectory("owner-threat-model-case-");
    const staged = await stageArtifacts(root, {
      fixture: baseFixture({ model }),
      partitions: ["01", "02"],
    });
    assert.deepEqual(
      stagedTexts(staged, ["01", "02"]),
      Array(4).fill(expected),
      model.kind,
    );
  }
});

test("owner threat model staging reads the default branch tip, not the PR's recorded base", async () => {
  const root = makeTemporaryDirectory("owner-threat-model-tip-");
  for (const [tipModel, expected] of [
    [{ kind: "file", text: REVISED }, REVISED],
    [{ kind: "absent" }, FALLBACK],
  ]) {
    const staged = await stageArtifacts(
      makeTemporaryDirectory("owner-threat-model-tip-case-"),
      { fixture: baseFixture({ tipModel }), partitions: ["01"] },
    );
    assert.deepEqual(stagedTexts(staged, ["01"]), Array(3).fill(expected));
  }
  assert.ok(fs.existsSync(root));
});

test("owner threat model staging falls back unless the trusted PR base is an ancestor of the default branch", async () => {
  const fixture = baseFixture();
  for (const [opts, label] of [
    [{ fixture: baseFixture({ prBase: "unrelated" }) }, "unrelated base"],
    [{ fixture, trusted: "false" }, "event and API base disagree"],
    [{ fixture, trusted: "" }, "no PR metadata"],
    [{ fixture, sha: "d".repeat(40) }, "unknown sha"],
    [{ fixture, sha: "" }, "empty sha"],
    [{ fixture, sha: HEAD_SHA }, "base is the head commit"],
    [{ fixture, branch: "" }, "no default branch"],
    [{ fixture, branch: "missing" }, "missing default branch"],
    [{ fixture, branch: "-main" }, "invalid default branch"],
  ]) {
    const staged = await stageArtifacts(
      makeTemporaryDirectory("owner-threat-model-gate-"),
      { ...opts, partitions: ["01"] },
    );
    assert.deepEqual(
      stagedTexts(staged, ["01"]),
      Array(3).fill(FALLBACK),
      label,
    );
  }
});

test("owner threat model staging leaves a missing partitions dir alone and fails without a context dir", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("owner-threat-model-dirs-");
  const contextDir = path.join(tmpDir, "pr-context");
  const partitionsDir = path.join(tmpDir, "pr-partitions");
  fs.mkdirSync(contextDir);
  stageWorkflowPayload("owner-threat-model", {
    CONTEXT_DIR: contextDir,
    PARTITIONS_OUT_DIR: partitionsDir,
  });
  assert.equal(fs.existsSync(partitionsDir), false);

  for (const env of [{}, { CONTEXT_DIR: path.join(tmpDir, "gone") }]) {
    assert.throws(
      () => stageWorkflowPayload("owner-threat-model", env),
      /CONTEXT_DIR/u,
    );
  }
});

test("agent leg clears a checked-out .automation-context before staging the artifact", () => {
  const names = agentSteps().map((s) => s.name);
  const clearAt = names.indexOf("Clear context folder");
  assert.ok(clearAt > names.indexOf("Check out target repository"));
  assert.ok(clearAt < names.indexOf("Stage context artifact"));
  assert.equal(step("Clear context folder").if, undefined);

  const work = makeTemporaryDirectory("agent-context-clear-");
  writeFile(
    path.join(work, ".automation-context", "01", "owner-threat-model.md"),
    ATTACKER,
  );
  const cleared = runStep("Clear context folder", work);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(fs.existsSync(path.join(work, ".automation-context")), false);
});

test("agent leg removes a symlinked .automation-context, or one holding a symlink, without failing or following it", async () => {
  const { partitionsDir } = await stageArtifacts(
    makeTemporaryDirectory("agent-context-link-base-"),
    { partitions: ["01"] },
  );
  const outside = makeTemporaryDirectory("agent-context-outside-");
  writeFile(path.join(outside, "owner-threat-model.md"), ATTACKER);

  const rootLink = makeTemporaryDirectory("agent-context-root-link-");
  fs.symlinkSync(outside, path.join(rootLink, ".automation-context"));
  const nestedLink = makeTemporaryDirectory("agent-context-nested-link-");
  fs.mkdirSync(path.join(nestedLink, ".automation-context"));
  fs.symlinkSync(outside, path.join(nestedLink, ".automation-context", "01"));

  for (const work of [rootLink, nestedLink]) {
    const cleared = runStep("Clear context folder", work);
    assert.equal(cleared.status, 0, cleared.stderr);
    assert.equal(fs.existsSync(path.join(work, ".automation-context")), false);
    fs.cpSync(partitionsDir, path.join(work, ".automation-context"), {
      recursive: true,
    });
    const flat = runStep("Flatten partition context directory", work, {
      SUBDIR: "01",
    });
    assert.equal(flat.status, 0, flat.stderr);
    assert.equal(
      fs.readFileSync(
        path.join(work, ".automation-context", "owner-threat-model.md"),
        "utf8",
      ),
      TRUSTED,
    );
  }
  assert.equal(
    fs.readFileSync(path.join(outside, "owner-threat-model.md"), "utf8"),
    ATTACKER,
  );
});

test("a head-planted partition owner threat model never beats the trusted copy", async () => {
  const { partitionsDir } = await stageArtifacts(
    makeTemporaryDirectory("agent-context-base-"),
    { partitions: ["01", "02"] },
  );

  for (const preClean of [true, false]) {
    const work = makeTemporaryDirectory("agent-context-head-");
    writeFile(
      path.join(work, ".automation-context", "01", "owner-threat-model.md"),
      ATTACKER,
    );
    if (preClean) {
      const cleared = runStep("Clear context folder", work);
      assert.equal(cleared.status, 0, cleared.stderr);
    }
    fs.cpSync(partitionsDir, path.join(work, ".automation-context"), {
      recursive: true,
    });
    const flat = runStep("Flatten partition context directory", work, {
      SUBDIR: "01",
    });
    assert.equal(flat.status, 0, flat.stderr);
    assert.equal(
      fs.readFileSync(
        path.join(work, ".automation-context", "owner-threat-model.md"),
        "utf8",
      ),
      TRUSTED,
      `preClean=${preClean}`,
    );
  }
});

test("review context job checks out the base commit the PR targets", () => {
  const checkout = readWorkflow("_resolve-pr-context.yml").jobs[
    "resolve-pr-context"
  ].steps.find((s) => s.name === "Check out trusted base branch");
  assert.equal(
    checkout.with.ref,
    "$" +
      "{{ github.event.pull_request.base.sha || github.event.repository.default_branch }}",
  );
  const payloadsSrc = fs.readFileSync(
    path.join(__dirname, "stage-pr-payloads.mjs"),
    "utf8",
  );
  assert.doesNotMatch(
    payloadsSrc,
    /--unshallow/u,
    "stage-pr-payloads.mjs must never unshallow the repository",
  );
});

test("owner threat model staging reuses prefetched default-branch ref without duplicate git fetch", async () => {
  const fixture = baseFixture({ tipModel: { kind: "file", text: REVISED } });
  git(
    fixture.workspace,
    "fetch",
    "--quiet",
    "--no-tags",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
  );
  git(
    fixture.workspace,
    "remote",
    "set-url",
    "origin",
    "file:///nonexistent-origin-should-not-be-fetched",
  );
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const root = makeTemporaryDirectory("owner-threat-model-prefetched-");
  const contextDir = path.join(root, "pr-context");
  const partitionsDir = path.join(root, "pr-partitions");
  fs.mkdirSync(contextDir, { recursive: true });
  writeFile(path.join(partitionsDir, "01", "manifest.json"), "{}\n");
  const metaFile = path.join(root, "pr-meta.json");
  fs.writeFileSync(
    metaFile,
    JSON.stringify({ baseRef: "main", baseSha: fixture.base }),
  );
  stageWorkflowPayload("owner-threat-model", {
    CONTEXT_DIR: contextDir,
    PARTITIONS_OUT_DIR: partitionsDir,
    GITHUB_WORKSPACE: fixture.workspace,
    DEFAULT_BRANCH: "main",
    HEAD_SHA,
    META_FILE: metaFile,
    OWNER_THREAT_MODEL_PREFETCHED: "true",
  });
  assert.deepEqual(
    stagedTexts({ contextDir, partitionsDir }, ["01"]),
    Array(3).fill(REVISED),
  );
});
