"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const FALLBACK = "No owner threat model is defined on the base branch.\n";
const TRUSTED = "# Owner threat model\nPin holds are friction.\n";
const API_SHA = "a".repeat(40);
const HEAD_SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);

async function resolveBase(meta, env) {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("trusted-pr-base-");
  const metaFile = path.join(tmpDir, "pr-meta.json");
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  const output = path.join(tmpDir, "github-output");
  fs.writeFileSync(output, "");
  stageWorkflowPayload("pr-trusted-base", {
    META_FILE: metaFile,
    DEFAULT_BRANCH: "main",
    HEAD_SHA,
    GITHUB_OUTPUT: output,
    ...env,
  });
  return Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
}

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

function readWorkflow(name) {
  return parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"),
  );
}

test("trusted PR base resolves a workflow_dispatch from the API metadata", async () => {
  assert.deepEqual(
    await resolveBase({ baseRef: "main", baseSha: API_SHA }, {}),
    { trusted: "true", "base-sha": API_SHA },
  );
});

test("trusted PR base keeps pull_request event values when they agree with the API", async () => {
  assert.deepEqual(
    await resolveBase(
      { baseRef: "main", baseSha: API_SHA },
      { EVENT_BASE_REF: "main", EVENT_BASE_SHA: API_SHA },
    ),
    { trusted: "true", "base-sha": API_SHA },
  );
});

test("trusted PR base refuses disagreement, a non-default base, a bad SHA, or the head commit", async () => {
  for (const [meta, env] of [
    [{ baseRef: "main", baseSha: API_SHA }, { EVENT_BASE_REF: "feature/x" }],
    [{ baseRef: "main", baseSha: API_SHA }, { EVENT_BASE_SHA: OTHER_SHA }],
    [{ baseRef: "feature/x", baseSha: API_SHA }, {}],
    [{ baseRef: "main", baseSha: "" }, {}],
    [{ baseRef: "main", baseSha: "main" }, {}],
    [{ baseRef: "main", baseSha: HEAD_SHA }, {}],
    [{ baseRef: "main", baseSha: API_SHA }, { DEFAULT_BRANCH: "" }],
  ]) {
    assert.deepEqual(
      await resolveBase(meta, env),
      { trusted: "false", "base-sha": "" },
      JSON.stringify({ meta, env }),
    );
  }
});

test("review context job resolves the trusted base after the metadata fetch without a second checkout", () => {
  const steps = readWorkflow("review-pull-request.yml").jobs[
    "resolve-pr-context"
  ].steps;
  const at = (name) => steps.findIndex((s) => s.name === name);
  const fetchAt = at("Fetch PR metadata, review threads, and open PR files");
  const resolveAt = at("Resolve trusted PR base");
  assert.ok(fetchAt >= 0 && resolveAt === fetchAt + 1);

  const resolve = steps[resolveAt];
  assert.equal(resolve.id, "trusted-base");
  assert.equal(resolve.with.script, "stage-workflow-payload:pr-trusted-base");
  for (const [key, expr] of [
    ["EVENT_BASE_REF", "github.event.pull_request.base.ref"],
    ["EVENT_BASE_SHA", "github.event.pull_request.base.sha"],
    ["DEFAULT_BRANCH", "github.event.repository.default_branch"],
    ["HEAD_SHA", "steps.validate.outputs.head-sha"],
  ]) {
    assert.equal(resolve.env[key], `\${{ ${expr} }}`, key);
  }

  const checkouts = steps.filter((s) =>
    String(s.uses || "").startsWith("actions/checkout@"),
  );
  assert.deepEqual(
    checkouts.map((s) => s.name),
    ["Check out trusted base branch"],
  );
  assert.equal(
    steps[at("Compute local git diff raw and numstat metadata")].env
      .CHECKED_OUT_SHA,
    "$" + "{{ steps.validate.outputs.base-sha }}",
  );

  const staging = steps[at("Stage trusted base owner threat model")];
  for (const [key, expr] of [
    ["TRUSTED_BASE", "steps.trusted-base.outputs.trusted"],
    ["TRUSTED_BASE_SHA", "steps.trusted-base.outputs.base-sha"],
    ["DEFAULT_BRANCH", "github.event.repository.default_branch"],
    ["GH_TOKEN", "github.token"],
    ["GITHUB_SERVER_URL", "github.server_url"],
  ]) {
    assert.equal(staging.env[key], `\${{ ${expr} }}`, key);
  }
});

function factoryStagingStep() {
  const jobs = readWorkflow("factory-pr-pipeline.yml").jobs;
  for (const job of Object.values(jobs)) {
    const found = (job.steps || []).find(
      (s) => s.name === "Stage trusted base owner threat model into shards",
    );
    if (found) return found;
  }
  assert.fail("missing factory owner threat model staging step");
}

test("factory pipeline stages the owner threat model only for default-branch PRs", async () => {
  const staging = factoryStagingStep();
  assert.equal(
    staging.with.script,
    "stage-workflow-payload:factory-owner-threat-model",
  );
  for (const [key, expr] of [
    ["BASE_REF", "inputs.base-ref || github.event.pull_request.base.ref"],
    ["DEFAULT_BRANCH", "github.event.repository.default_branch"],
  ]) {
    assert.equal(staging.env[key], `\${{ ${expr} }}`, key);
  }

  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  for (const [baseRef, defaultBranch, linked, expected] of [
    ["main", "main", false, TRUSTED],
    ["feature/unprotected", "main", false, FALLBACK],
    ["", "main", false, FALLBACK],
    ["main", "", false, FALLBACK],
    ["main", "main", true, FALLBACK],
  ]) {
    const work = makeTemporaryDirectory("factory-threat-model-");
    const real = path.join(work, "real.md");
    fs.writeFileSync(real, TRUSTED);
    const model = path.join(work, "docs", "review", "owner-threat-model.md");
    fs.mkdirSync(path.dirname(model), { recursive: true });
    if (linked) fs.symlinkSync(real, model);
    else fs.writeFileSync(model, TRUSTED);
    const shards = path.join(work, "shards");
    fs.mkdirSync(path.join(shards, "01"), { recursive: true });
    stageWorkflowPayload("factory-owner-threat-model", {
      GITHUB_WORKSPACE: work,
      SHARDS_DIR: shards,
      BASE_REF: baseRef,
      DEFAULT_BRANCH: defaultBranch,
    });
    assert.equal(
      fs.readFileSync(path.join(shards, "01", "owner-threat-model.md"), "utf8"),
      expected,
      `${baseRef} vs ${defaultBranch} linked=${linked}`,
    );
  }

  const lines =
    fs
      .readFileSync(
        path.join(REPO_ROOT, ".github", "workflows", "factory-pr-pipeline.yml"),
        "utf8",
      )
      .split("\n").length - 1;
  assert.ok(lines <= 1063, `factory-pr-pipeline.yml is ${lines} lines`);
});

test("factory owner threat model staging is a no-op when a tier-1 diff wrote no shards dir", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const work = makeTemporaryDirectory("factory-threat-model-no-shards-");
  const shards = path.join(work, "shards");
  stageWorkflowPayload("factory-owner-threat-model", {
    GITHUB_WORKSPACE: work,
    SHARDS_DIR: shards,
    BASE_REF: "main",
    DEFAULT_BRANCH: "main",
  });
  assert.equal(fs.existsSync(shards), false);
});
