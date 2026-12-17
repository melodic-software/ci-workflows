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
const markdownStep = checks.jobs["run-checks"].steps
  .flatMap((step) => step?.parallel ?? [step])
  .find((step) => step?.id === "markdown");
const extraGlobs = checks.on.workflow_call.inputs["markdown-extra-globs"];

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

test("markdown-extra-globs is an optional string and defaults empty", () => {
  assert.ok(extraGlobs, "run-checks.yml has no markdown-extra-globs input");
  assert.equal(extraGlobs.type, "string");
  assert.equal(extraGlobs.default, "");
  assert.notEqual(extraGlobs.required, true);
  assert.match(extraGlobs.description, /space-separated/iu);
});

test("the markdown, link and static-analysis checks run after the parallel group and the policy checks", () => {
  const { steps } = checks.jobs["run-checks"];
  const checkSteps = steps
    .slice(steps.findIndex((step) => step.parallel))
    .filter(
      (step) =>
        step.parallel ||
        (step["continue-on-error"] && step.id !== "emit-telemetry"),
    );
  assert.deepEqual(
    checkSteps.map((step) => step.id ?? "parallel"),
    [
      "parallel",
      "max_file_lines",
      "policy_ratchets",
      "markdown",
      "lychee_offline",
      "static_analysis",
    ],
  );
  const parallelIds = checkSteps[0].parallel.map((step) => step.id);
  for (const id of ["markdown", "lychee_offline", "static_analysis"]) {
    assert.equal(parallelIds.includes(id), false, id);
  }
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
    legacyInputsJson: JSON.stringify({ "markdown-extra-globs": "" }),
  })["markdown-globs"];
  assert.equal(forwarded, BASE_GLOB);
  assert.deepEqual(wordSplit(forwarded), [BASE_GLOB]);
});

test("dotfiles template paths are appended after the composite default", async () => {
  const resolveRunChecksOptions = await loadResolveOptions();
  const forwarded = resolveRunChecksOptions({
    rootDir: repoRoot,
    legacyInputsJson: JSON.stringify({
      "markdown-extra-globs": DOTFILES_EXTRA,
    }),
  })["markdown-globs"];
  assert.equal(forwarded, `${BASE_GLOB} ${DOTFILES_EXTRA}`);
  assert.deepEqual(wordSplit(forwarded), [
    BASE_GLOB,
    ...DOTFILES_EXTRA.split(" "),
  ]);
});
