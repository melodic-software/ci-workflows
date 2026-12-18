"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");

function readRepo(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

const checks = parseWorkflow(readRepo(".github/workflows/run-checks.yml"));
const markdownAction = parseWorkflow(
  readRepo(".github/actions/markdownlint/action.yml"),
);
const markdownRunner = readRepo(".github/actions/markdownlint/run.sh");
const markdownStep = checks.jobs["run-repo-code-checks"].steps
  .flatMap((step) => step?.parallel ?? [step])
  .find((step) => step?.id === "markdown");
const optionsJsonInput = checks.on.workflow_call.inputs["options-json"];

const BASE_GLOB = "**/*.md";
const DOTFILES_EXTRA = [
  "dot_claude/CLAUDE.md.tmpl",
  "dot_codex/AGENTS.md.tmpl",
  ".chezmoitemplates/agent-instructions-shared",
].join(" ");

assert.ok(markdownStep !== undefined, "run-checks.yml has no markdown step");

function wordSplit(value) {
  const readLine = /^read -r -d '' -a globs <<<"\$GLOBS" \|\| true$/mu.exec(
    markdownRunner,
  );
  assert.ok(readLine, "the composite no longer word-splits globs with read -a");
  const script = [
    "set -euo pipefail",
    "globs=()",
    readLine[0],
    "printf '%s\\n' \"" + "$" + '{globs[@]}"',
    "",
  ].join("\n");
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, GLOBS: value },
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  if (result.stdout === "") return [];
  return result.stdout.replace(/\n$/u, "").split("\n");
}

test("options-json is an optional string and defaults to empty JSON object", () => {
  assert.ok(optionsJsonInput, "run-checks.yml has no options-json input");
  assert.equal(optionsJsonInput.type, "string");
  assert.equal(optionsJsonInput.default, "{}");
  assert.notEqual(optionsJsonInput.required, true);
});

const REPO_CODE_CHECKS = ["markdown", "lychee_offline", "static_analysis"];
const ids = (job) =>
  checks.jobs[job].steps
    .flatMap((step) => step.parallel ?? [step])
    .map((step) => step.id);
const repoCodeJob = checks.jobs["run-repo-code-checks"];

test("checks that run repository code have their own job", () => {
  assert.deepEqual(
    ids("run-repo-code-checks").filter(
      (id) =>
        id && !["opts", "detect", "stage-outcome", "outcome"].includes(id),
    ),
    REPO_CODE_CHECKS,
  );
  for (const id of REPO_CODE_CHECKS) {
    assert.equal(ids("run-checks").includes(id), false, id);
  }
  assert.equal(repoCodeJob.needs, undefined, "the job doesn't wait");
  assert.equal(repoCodeJob.if, undefined, "the job always runs");
  assert.deepEqual(repoCodeJob.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  assert.equal(repoCodeJob["runs-on"], checks.jobs["run-checks"]["runs-on"]);
  assert.equal(
    repoCodeJob["timeout-minutes"],
    checks.jobs["run-checks"]["timeout-minutes"],
  );
  assert.deepEqual(
    repoCodeJob.steps
      .filter(
        (step) => step.uses === "$/.github/actions/setup-check-tool-cache",
      )
      .map((step) => step.with.mode),
    ["restore"],
    "the job restores the shared tool cache and never saves it",
  );
});

test("run-checks keeps the trimmed shared tool cache save gate", () => {
  const save = checks.jobs["run-checks"].steps.filter(
    (step) =>
      step.uses === "$/.github/actions/setup-check-tool-cache" &&
      step.with.mode === "save",
  );
  assert.equal(save.length, 1);
  assert.equal(
    save[0].if,
    "${{ always() && !cancelled() && steps.tool_cache.outputs.cache-key != '' }}",
  );
});

function outcomeFor(jobs) {
  const expression = checks.on.workflow_call.outputs.outcome.value
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(/jobs\.([a-z-]+)\.outputs\.outcome/gu, (_, job) =>
      JSON.stringify(jobs[job]),
    )
    .replace(/([!=])=/gu, "$1==")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z=&|()-]+$/u);
  return Function(`return (${expression});`)();
}

test("the workflow outcome is success only when both jobs report success", () => {
  for (const [main, repoCode, expected] of [
    ["success", "success", "success"],
    ["success", "failure", "failure"],
    ["success", "", "failure"],
    ["failure", "success", "failure"],
    ["", "success", "failure"],
    ["", "", "failure"],
  ]) {
    assert.equal(
      outcomeFor({ "run-checks": main, "run-repo-code-checks": repoCode }),
      expected,
      JSON.stringify([main, repoCode]),
    );
  }
});

test("each job stages the outcome of every check step it runs, and only those", () => {
  for (const job of ["run-checks", "run-repo-code-checks"]) {
    const steps = checks.jobs[job].steps.flatMap((s) => s.parallel ?? [s]);
    const staged = Object.values(
      steps.find((step) => step.id === "stage-outcome").env,
    ).join(" ");
    const checkIds = steps
      .filter((s) => s["continue-on-error"] && s.id !== "emit-telemetry")
      .map((s) => s.id);
    assert.ok(checkIds.length > 0, job);
    for (const id of checkIds) {
      assert.match(
        staged,
        new RegExp(`steps\\.${id}\\.outcome`, "u"),
        `${job}: ${id}`,
      );
    }
    for (const [, id] of staged.matchAll(/steps\.([a-z_]+)\./gu)) {
      assert.ok(
        steps.some((step) => step.id === id),
        `${job}: ${id}`,
      );
    }
  }
  const stage = (job) =>
    checks.jobs[job].steps.find((step) => step.id === "stage-outcome").env;
  for (const key of [
    "MARKDOWN",
    "LYCHEE_OFFLINE",
    "BIOME",
    "RUFF",
    "GOLANGCI",
    "KNIP",
    "VULTURE",
    "AST_GREP",
    "TY",
    "HADOLINT",
    "YAMLLINT",
    "TOMBI",
  ]) {
    assert.equal(stage("run-checks")[key], undefined, key);
    assert.notEqual(stage("run-repo-code-checks")[key], undefined, key);
  }
  assert.equal(stage("run-repo-code-checks").OSV_SCANNER, undefined);
  assert.match(
    stage("run-checks").OSV_SCANNER,
    /steps\.osv_scanner\.outputs\.osv-scanner-outcome/u,
  );
});

test("the dependency scan runs in run-checks and the other static-analysis tools with repository code", async () => {
  const resolve = await loadResolveOptions();
  const out = resolve({ rootDir: repoRoot, optionsJson: "{}" });
  const tools = (key) => JSON.parse(out[key]).tools.split(",");
  assert.deepEqual(tools("osv-scanner-options-json"), ["osv-scanner"]);
  assert.equal(
    tools("repo-code-static-analysis-options-json").includes("osv-scanner"),
    false,
  );
  const step = (job, id) =>
    checks.jobs[job].steps.find((candidate) => candidate.id === id);
  assert.equal(
    step("run-checks", "osv_scanner").with["options-json"],
    "${{ steps.opts.outputs.osv-scanner-options-json }}",
  );
  assert.equal(
    step("run-repo-code-checks", "static_analysis").with["options-json"],
    "${{ steps.opts.outputs.repo-code-static-analysis-options-json }}",
  );
});

async function loadResolveOptions() {
  const mod = await import(
    pathToFileURL(
      path.join(
        repoRoot,
        ".github",
        "actions",
        "resolve-run-checks-options",
        "resolve.ts",
      ),
    ).href
  );
  return mod.resolveRunChecksOptions;
}

test("the markdown step forwards resolved globs and repeats the composite default", () => {
  assert.equal(markdownAction.inputs.globs.default, BASE_GLOB);
  assert.equal(
    markdownStep.with.globs,
    `\${{ steps.opts.outputs.markdown-globs }}`,
  );
});

test("an empty extra value resolves to the composite default only", async () => {
  const resolveRunChecksOptions = await loadResolveOptions();
  const forwarded = resolveRunChecksOptions({
    rootDir: repoRoot,
    optionsJson: JSON.stringify({ "markdown-extra-globs": "" }),
  })["markdown-globs"];
  assert.equal(forwarded, BASE_GLOB);
  assert.deepEqual(wordSplit(forwarded), [BASE_GLOB]);
});

test("dotfiles template paths are appended after the composite default", async () => {
  const resolveRunChecksOptions = await loadResolveOptions();
  const forwarded = resolveRunChecksOptions({
    rootDir: repoRoot,
    optionsJson: JSON.stringify({
      "markdown-extra-globs": DOTFILES_EXTRA,
    }),
  })["markdown-globs"];
  assert.equal(forwarded, `${BASE_GLOB} ${DOTFILES_EXTRA}`);
  assert.deepEqual(wordSplit(forwarded), [
    BASE_GLOB,
    ...DOTFILES_EXTRA.split(" "),
  ]);
});
