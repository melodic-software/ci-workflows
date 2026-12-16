"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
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
