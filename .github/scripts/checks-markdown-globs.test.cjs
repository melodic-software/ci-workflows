"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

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
const extraGlobs = checks.on.workflow_call.inputs["markdown-extra-globs"];

const BASE_GLOB = "**/*.md";
const DOTFILES_EXTRA = [
  "dot_claude/CLAUDE.md.tmpl",
  "dot_codex/AGENTS.md.tmpl",
  ".chezmoitemplates/agent-instructions-shared",
].join(" ");

assert.ok(markdownStep !== undefined, "run-checks.yml has no markdown step");

function forwardedGlobs(extra) {
  return extra === "" ? BASE_GLOB : `${BASE_GLOB} ${extra}`;
}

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

const REPO_CODE_CHECKS = ["markdown", "lychee_offline", "static_analysis"];
const ids = (job) =>
  checks.jobs[job].steps
    .flatMap((step) => step.parallel ?? [step])
    .map((step) => step.id);

test("checks that run repository code have their own job", () => {
  assert.deepEqual(
    ids("run-repo-code-checks").filter(
      (id) => id && !["detect", "stage-outcome", "outcome"].includes(id),
    ),
    REPO_CODE_CHECKS,
  );
  for (const id of REPO_CODE_CHECKS) {
    assert.equal(ids("run-checks").includes(id), false, id);
  }
  assert.equal(
    checks.jobs["run-repo-code-checks"].needs,
    undefined,
    "the job doesn't wait for the other checks",
  );
  assert.deepEqual(
    checks.jobs["run-repo-code-checks"].steps
      .filter((step) => step.with?.mode === "save")
      .map((step) => step.name),
    [],
    "the job has no step that saves the shared tool cache",
  );
});

function outcomeFor(jobs) {
  const expression = checks.on.workflow_call.outputs.outcome.value
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(/jobs\.([a-z-]+)\.(result|outputs\.outcome)/gu, (_, job, key) =>
      JSON.stringify(jobs[job][key === "result" ? 0 : 1]),
    )
    .replaceAll("==", "===")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z=&|()-]+$/u);
  return Function(`return (${expression});`)();
}

test("the workflow outcome is success only when both jobs pass", () => {
  const pass = ["success", "success"];
  const cases = [
    [pass, pass, "success"],
    [pass, ["skipped", ""], "success"],
    [pass, ["failure", "success"], "failure"],
    [pass, ["failure", "failure"], "failure"],
    [pass, ["failure", ""], "failure"],
    [pass, ["cancelled", ""], "failure"],
    [pass, ["success", ""], "failure"],
    [["failure", "success"], pass, "failure"],
    [["success", "failure"], pass, "failure"],
    [["cancelled", ""], ["skipped", ""], "failure"],
  ];
  for (const [main, repoCode, expected] of cases) {
    assert.equal(
      outcomeFor({ "run-checks": main, "run-repo-code-checks": repoCode }),
      expected,
      JSON.stringify([main, repoCode]),
    );
  }
});

test("each job stages the outcome of every check step it runs", () => {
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
  }
  const stage = (job) =>
    checks.jobs[job].steps.find((step) => step.id === "stage-outcome").env;
  for (const key of ["MARKDOWN", "LYCHEE_OFFLINE", "BIOME"]) {
    assert.equal(stage("run-checks")[key], undefined, key);
    assert.notEqual(stage("run-repo-code-checks")[key], undefined, key);
  }
  assert.equal(stage("run-repo-code-checks").OSV_SCANNER, undefined);
  assert.match(
    stage("run-checks").OSV_SCANNER,
    /steps\.osv_scanner\.outputs\.osv-scanner-outcome/u,
  );
  const staticAnalysis = checks.jobs["run-repo-code-checks"].steps.find(
    (step) => step.id === "static_analysis",
  );
  const staged = Object.values(stage("run-repo-code-checks")).join(" ");
  for (const tool of staticAnalysis.with.tools.split(",")) {
    assert.ok(
      staged.includes(`steps.static_analysis.outputs.${tool}-outcome`),
      tool,
    );
  }
});

test("the dependency scan runs in run-checks, not with repository code", () => {
  const osv = checks.jobs["run-checks"].steps.find(
    (step) => step.id === "osv_scanner",
  );
  assert.equal(osv.with.tools, "osv-scanner");
  const staticAnalysis = checks.jobs["run-repo-code-checks"].steps.find(
    (step) => step.id === "static_analysis",
  );
  assert.equal(
    staticAnalysis.with.tools.split(",").includes("osv-scanner"),
    false,
  );
  assert.doesNotMatch(staticAnalysis.if, /inputs\.osv-scanner/u);
  assert.doesNotMatch(
    checks.jobs["run-repo-code-checks"].if,
    /inputs\.osv-scanner/u,
  );
});

test("the markdown step forwards globs and repeats the composite default", () => {
  assert.equal(markdownAction.inputs.globs.default, BASE_GLOB);
  assert.equal(
    markdownStep.with.globs,
    `\${{ case(inputs.markdown-extra-globs == '', '${BASE_GLOB}', format('${BASE_GLOB} {0}', inputs.markdown-extra-globs)) }}`,
  );
});

test("an empty extra value resolves to the composite default only", () => {
  const forwarded = forwardedGlobs("");
  assert.equal(forwarded, BASE_GLOB);
  assert.deepEqual(wordSplit(forwarded), [BASE_GLOB]);
});

test("dotfiles template paths are appended after the composite default", () => {
  const forwarded = forwardedGlobs(DOTFILES_EXTRA);
  assert.equal(forwarded, `${BASE_GLOB} ${DOTFILES_EXTRA}`);
  assert.deepEqual(wordSplit(forwarded), [
    BASE_GLOB,
    ...DOTFILES_EXTRA.split(" "),
  ]);
});
