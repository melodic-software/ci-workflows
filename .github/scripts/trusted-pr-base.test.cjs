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
const FALLBACK = "No owner threat model is defined on the base branch.\n";
const TRUSTED = "# Owner threat model\nPin holds are friction.\n";
const API_SHA = "a".repeat(40);
const TIP_SHA = "b".repeat(40);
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

test("trusted PR base resolves a workflow_dispatch from the API metadata and asks for a base re-checkout", async () => {
  assert.deepEqual(
    await resolveBase(
      { baseRef: "main", baseSha: API_SHA },
      { CHECKED_OUT_SHA: TIP_SHA },
    ),
    { trusted: "true", "base-sha": API_SHA, recheckout: "true" },
  );
});

test("trusted PR base keeps pull_request event values when they agree with the API", async () => {
  assert.deepEqual(
    await resolveBase(
      { baseRef: "main", baseSha: API_SHA },
      {
        EVENT_BASE_REF: "main",
        EVENT_BASE_SHA: API_SHA,
        CHECKED_OUT_SHA: API_SHA,
      },
    ),
    { trusted: "true", "base-sha": API_SHA, recheckout: "false" },
  );
});

test("trusted PR base refuses disagreement, a non-default base, a bad SHA, or the head commit", async () => {
  for (const [meta, env] of [
    [
      { baseRef: "main", baseSha: API_SHA },
      { EVENT_BASE_REF: "feature/x", CHECKED_OUT_SHA: API_SHA },
    ],
    [
      { baseRef: "main", baseSha: API_SHA },
      { EVENT_BASE_SHA: OTHER_SHA, CHECKED_OUT_SHA: OTHER_SHA },
    ],
    [{ baseRef: "feature/x", baseSha: API_SHA }, { CHECKED_OUT_SHA: TIP_SHA }],
    [{ baseRef: "main", baseSha: "" }, { CHECKED_OUT_SHA: TIP_SHA }],
    [{ baseRef: "main", baseSha: "main" }, { CHECKED_OUT_SHA: TIP_SHA }],
    [{ baseRef: "main", baseSha: HEAD_SHA }, { CHECKED_OUT_SHA: TIP_SHA }],
    [
      { baseRef: "main", baseSha: API_SHA },
      { DEFAULT_BRANCH: "", CHECKED_OUT_SHA: TIP_SHA },
    ],
  ]) {
    assert.deepEqual(
      await resolveBase(meta, env),
      { trusted: "false", "base-sha": "", recheckout: "false" },
      JSON.stringify({ meta, env }),
    );
  }
});

test("review context job resolves the trusted base after the metadata fetch and re-checks it out before staging", () => {
  const steps = readWorkflow("review-pull-request.yml").jobs[
    "resolve-pr-context"
  ].steps;
  const at = (name) => steps.findIndex((s) => s.name === name);
  const fetchAt = at("Fetch PR metadata, review threads, and open PR files");
  const resolveAt = at("Resolve trusted PR base");
  const recheckoutAt = at("Check out trusted PR base commit");
  assert.ok(fetchAt >= 0 && resolveAt === fetchAt + 1);
  assert.equal(recheckoutAt, resolveAt + 1);
  assert.ok(
    recheckoutAt < at("Compute local git diff raw and numstat metadata"),
  );

  const resolve = steps[resolveAt];
  assert.equal(resolve.id, "trusted-base");
  assert.equal(resolve.with.script, "stage-workflow-payload:pr-trusted-base");
  assert.equal(
    resolve.env.EVENT_BASE_REF,
    "$" + "{{ github.event.pull_request.base.ref }}",
  );
  assert.equal(
    resolve.env.EVENT_BASE_SHA,
    "$" + "{{ github.event.pull_request.base.sha }}",
  );
  assert.equal(
    resolve.env.DEFAULT_BRANCH,
    "$" + "{{ github.event.repository.default_branch }}",
  );
  assert.equal(
    resolve.env.CHECKED_OUT_SHA,
    "$" + "{{ steps.validate.outputs.base-sha }}",
  );

  const recheckout = steps[recheckoutAt];
  assert.equal(
    recheckout.if,
    "$" + "{{ steps.trusted-base.outputs.recheckout == 'true' }}",
  );
  assert.equal(
    recheckout.with.ref,
    "$" + "{{ steps.trusted-base.outputs.base-sha }}",
  );
  assert.equal(recheckout.with["persist-credentials"], false);

  const staging = steps.find(
    (s) => s.name === "Stage trusted base owner threat model",
  );
  assert.equal(
    staging.env.TRUSTED_BASE,
    "$" + "{{ steps.trusted-base.outputs.trusted }}",
  );
  assert.equal(
    staging.env.TRUSTED_BASE_SHA,
    "$" + "{{ steps.trusted-base.outputs.base-sha }}",
  );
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

test("factory pipeline stages the owner threat model only for default-branch PRs", () => {
  const staging = factoryStagingStep();
  assert.equal(
    staging.env.BASE_REF,
    "$" + "{{ inputs.base-ref || github.event.pull_request.base.ref }}",
  );
  assert.equal(
    staging.env.DEFAULT_BRANCH,
    "$" + "{{ github.event.repository.default_branch }}",
  );

  for (const [baseRef, defaultBranch, expected] of [
    ["main", "main", TRUSTED],
    ["feature/unprotected", "main", FALLBACK],
    ["", "main", FALLBACK],
    ["main", "", FALLBACK],
  ]) {
    const work = makeTemporaryDirectory("factory-threat-model-");
    fs.mkdirSync(path.join(work, "docs", "review"), { recursive: true });
    fs.writeFileSync(
      path.join(work, "docs", "review", "owner-threat-model.md"),
      TRUSTED,
    );
    const shards = path.join(work, "shards");
    fs.mkdirSync(path.join(shards, "01"), { recursive: true });
    const run = spawnSync("bash", ["-c", staging.run], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...process.env,
        SHARDS_DIR: shards,
        BASE_REF: baseRef,
        DEFAULT_BRANCH: defaultBranch,
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      fs.readFileSync(path.join(shards, "01", "owner-threat-model.md"), "utf8"),
      expected,
      `${baseRef} vs ${defaultBranch}`,
    );
  }
});
