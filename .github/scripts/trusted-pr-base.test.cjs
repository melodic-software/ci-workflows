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
  const { resolveTrustedPrBaseSha } = await loadEsm("stage-pr-payloads.mjs");
  const tmpDir = makeTemporaryDirectory("trusted-pr-base-");
  const metaFile = path.join(tmpDir, "pr-meta.json");
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  return resolveTrustedPrBaseSha({
    META_FILE: metaFile,
    DEFAULT_BRANCH: "main",
    HEAD_SHA,
    ...env,
  });
}

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

function readWorkflow(name) {
  return parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"),
  );
}

function readAction(name) {
  return parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "actions", name, "action.yml"),
      "utf8",
    ),
  );
}

test("trusted PR base resolves a workflow_dispatch from the API metadata", async () => {
  assert.deepEqual(
    await resolveBase({ baseRef: "main", baseSha: API_SHA }, {}),
    API_SHA,
  );
});

test("trusted PR base keeps pull_request event values when they agree with the API", async () => {
  assert.deepEqual(
    await resolveBase(
      { baseRef: "main", baseSha: API_SHA },
      { EVENT_BASE_REF: "main", EVENT_BASE_SHA: API_SHA },
    ),
    API_SHA,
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
      "",
      JSON.stringify({ meta, env }),
    );
  }
});

test("trusted PR base needs PR metadata", async () => {
  const { resolveTrustedPrBaseSha } = await loadEsm("stage-pr-payloads.mjs");
  assert.equal(
    resolveTrustedPrBaseSha({ DEFAULT_BRANCH: "main", HEAD_SHA }),
    "",
  );
});

test("review context job stages the owner threat model right after partitioning, without a second checkout", () => {
  const steps = readWorkflow("_resolve-pr-context.yml").jobs[
    "resolve-pr-context"
  ].steps;
  const at = (name) => steps.findIndex((s) => s.name === name);
  assert.equal(at("Resolve trusted PR base"), -1);
  assert.ok(
    at("Fetch PR metadata, review threads, and open PR files") <
      at("Partition PR diff"),
  );

  const partition = steps[at("Partition PR diff")];
  assert.equal(partition.id, "partition");
  assert.equal(partition.uses, "$/.github/actions/collect-pr-review-context");
  for (const [key, expr] of [
    ["config-path", "steps.opts.outputs.config-path"],
    ["head-sha", "steps.validate.outputs.head-sha"],
    [
      "stage-owner-threat-model",
      "steps.cred.outputs.all-ai-disabled != 'true'",
    ],
  ]) {
    assert.equal(partition.with[key], `\${{ ${expr} }}`, key);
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
});

test("PR review context action stages the owner threat model after partitioning from trusted event and metadata values", () => {
  const action = readAction("collect-pr-review-context");
  const steps = action.runs.steps;
  assert.deepEqual(
    steps.map((s) => s.name),
    ["Partition PR diff", "Stage trusted base owner threat model"],
  );
  const [partition, staging] = steps;
  assert.equal(partition.id, "partition");
  assert.equal(partition.with.command, "partition-pr-diff");
  for (const output of [
    "partition-count",
    "coverage-mode",
    "partition-matrix",
    "partition-summary-json",
  ]) {
    assert.equal(
      action.outputs[output].value,
      `\${{ steps.partition.outputs.${output} }}`,
      output,
    );
  }

  assert.equal(
    staging.if,
    "$" + "{{ inputs.stage-owner-threat-model == 'true' }}",
  );
  assert.equal(
    staging.with.script,
    "stage-workflow-payload:owner-threat-model",
  );
  for (const [key, expr] of [
    ["META_FILE", "runner.temp }}/pr-meta.json"],
    ["EVENT_BASE_REF", "github.event.pull_request.base.ref }}"],
    ["EVENT_BASE_SHA", "github.event.pull_request.base.sha }}"],
    ["HEAD_SHA", "inputs.head-sha }}"],
    ["DEFAULT_BRANCH", "github.event.repository.default_branch }}"],
    ["CONTEXT_DIR", "runner.temp }}/pr-context"],
    ["PARTITIONS_OUT_DIR", "runner.temp }}/pr-partitions"],
    ["GH_TOKEN", "github.token }}"],
    ["GITHUB_SERVER_URL", "github.server_url }}"],
  ]) {
    assert.equal(staging.env[key], `\${{ ${expr}`, key);
  }
});
