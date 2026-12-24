"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");

function readRepo(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

const checks = parseWorkflow(readRepo(".github/workflows/run-checks.yml"));
const markdownAction = parseWorkflow(readRepo(".github/actions/markdownlint/action.yml"));
const markdownRunner = readRepo(".github/actions/markdownlint/run.sh");
const flatten = (steps) =>
  steps.flatMap((step) => (step.parallel ? flatten(step.parallel) : [step]));
const markdownStep = flatten(checks.jobs["run-repo-code-checks"]?.steps ?? []).find(
  (step) => step.id === "markdown",
);
const optionsJsonInput = checks.on.workflow_call.inputs["options-json"];

const BASE_GLOB = "**/*.md";
const DOTFILES_EXTRA = [
  "dot_claude/CLAUDE.md.tmpl",
  "dot_codex/AGENTS.md.tmpl",
  ".chezmoitemplates/agent-instructions-shared",
].join(" ");

assert.ok(markdownStep !== undefined, "run-checks.yml has no markdown step");

function wordSplit(value) {
  const readLine = /^read -r -d '' -a globs <<<"\$GLOBS" \|\| true$/mu.exec(markdownRunner);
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

const DEFAULT_RUNNER_ROLE = "LIGHT";
const SMALL_RUNNER_TIMEOUT_MINUTES = 15;
const RUNNER_ROLE_EXPRESSION = `\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || (contains(inputs.runner-role, 'LIGHT') && 'ubuntu-slim' || 'ubuntu-24.04') }}`;

test("runner-role defaults to LIGHT with a BUILD opt-out and fits the small runner limit", () => {
  const runnerRoleInput = checks.on.workflow_call.inputs["runner-role"];
  assert.ok(runnerRoleInput, "run-checks.yml has no runner-role input");
  assert.equal(runnerRoleInput.type, "string");
  assert.equal(runnerRoleInput.default, DEFAULT_RUNNER_ROLE);
  assert.notEqual(runnerRoleInput.required, true);
  for (const name of ["run-checks", "run-repo-code-checks"]) {
    const targetJob = job(name);
    assert.equal(targetJob["runs-on"], RUNNER_ROLE_EXPRESSION, name);
    assert.ok(
      typeof targetJob["timeout-minutes"] === "number" &&
        targetJob["timeout-minutes"] <= SMALL_RUNNER_TIMEOUT_MINUTES,
      `${name} timeout-minutes must fit the small runner limit`,
    );
  }
  for (const [role, expected] of [
    ["LIGHT", "ubuntu-slim"],
    ["HOSTED_LIGHT", "ubuntu-slim"],
    ["BUILD", "ubuntu-24.04"],
    ["AGENT", "ubuntu-24.04"],
    ["HOSTED_BUILD", "ubuntu-24.04"],
  ]) {
    assert.equal(
      evaluate(RUNNER_ROLE_EXPRESSION, {
        vars: {},
        inputs: { "runner-role": role },
      }),
      expected,
      `${role} public fallback`,
    );
  }
});

test("check-static-analysis installs Go on demand with cache disabled for ubuntu-slim golangci", () => {
  const staticAnalysisAction = parseWorkflow(
    readRepo(".github/actions/check-static-analysis/action.yml"),
  );
  const setupGoStep = staticAnalysisAction.runs.steps.find((step) =>
    String(step.uses ?? "").startsWith("actions/setup-go@"),
  );
  assert.ok(setupGoStep, "check-static-analysis must include actions/setup-go");
  assert.equal(setupGoStep.if, `\${{ steps.probe.outputs.needs-go == 'true' }}`);
  assert.equal(setupGoStep.with?.["go-version-file"], `\${{ steps.probe.outputs.go-mod-path }}`);
  assert.equal(String(setupGoStep.with?.cache), "false");
});

const REPO_CODE_PARALLEL_CHECKS = [
  "lychee_offline",
  "markdown",
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnet_format",
];
const REPO_CODE_CHECKS = [...REPO_CODE_PARALLEL_CHECKS, "static_analysis"];
const job = (name) => {
  assert.ok(checks.jobs[name], `run-checks.yml has no ${name} job`);
  return checks.jobs[name];
};
const ids = (name) => flatten(job(name).steps).map((step) => step.id);

test("checks that run repository code have their own job", () => {
  const repoCodeJob = job("run-repo-code-checks");
  assert.deepEqual(
    repoCodeJob.steps.map((step) =>
      step.parallel ? "parallel" : (step.id ?? step.uses?.split("@")[0]),
    ),
    [
      "actions/checkout",
      "$/.github/actions/setup-pinned-node",
      "opts",
      "trace",
      "detect",
      "tool_cache",
      "$/.github/actions/download-standards",
      "parallel",
      "static_analysis",
      "stage-outcome",
      "outcome",
      undefined,
      "emit-telemetry",
    ],
  );
  const parallelStep = repoCodeJob.steps.find((step) => step.parallel);
  assert.deepEqual(
    parallelStep.parallel.map((step) => step.id),
    REPO_CODE_PARALLEL_CHECKS,
  );
  for (const id of REPO_CODE_CHECKS) {
    assert.equal(ids("run-checks").includes(id), false, id);
  }
  assert.equal(repoCodeJob["cache-mode"], "read");
  assert.equal(repoCodeJob.needs, undefined, "the job doesn't wait");
  assert.equal(repoCodeJob.if, undefined, "the job always runs");
  assert.deepEqual(repoCodeJob.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  assert.equal(repoCodeJob["runs-on"], job("run-checks")["runs-on"]);
  assert.equal(repoCodeJob["timeout-minutes"], job("run-checks")["timeout-minutes"]);
});

test("both check jobs add the shipped path filters to the caller's", () => {
  for (const id of ["run-checks", "run-repo-code-checks"]) {
    const detect = flatten(job(id).steps).find((step) => step.id === "detect");
    assert.deepEqual(
      detect.with,
      { filters: `\${{ inputs.filters }}`, defaults: "run-checks" },
      id,
    );
  }
  const { filters } = checks.on.workflow_call.inputs;
  assert.equal(filters.default, "");
  assert.notEqual(filters.required, true);
});

test("the typos and editorconfig checks receive the resolved exclusions", () => {
  const options = (id) => flatten(job("run-checks").steps).find((step) => step.id === id).with;
  assert.deepEqual(options("typos"), {
    "options-json": `\${{ steps.opts.outputs.typos-options-json }}`,
  });
  assert.deepEqual(options("editorconfig"), {
    exclude: `\${{ steps.opts.outputs.editorconfig-exclude }}`,
  });
});

const ALLOWED_ACTIONS = {
  "actions/checkout": (step) => String(step.with?.["persist-credentials"]) === "false",
  "actions/github-script": (_step, callers) =>
    [
      "job > $/.github/actions/detect-changes",
      "job > $/.github/actions/run-automation-script",
    ].includes(callers.join(" > ")),
  "actions/upload-artifact": () => true,
  "actions/cache/restore": () => true,
  "actions/cache/save": (_step, callers) =>
    callers.join(" > ") ===
      "job > $/.github/actions/lychee-offline[save-cache=false] > $/.github/actions/install-lychee" ||
    callers.join(" > ") === "job > $/.github/actions/setup-check-tool-cache[mode=restore]",
  "astral-sh/setup-uv": (step) => String(step.with?.["enable-cache"]) === "false",
  "actions/setup-dotnet": (step) => String(step.with?.cache ?? "false") === "false",
  "actions/setup-go": (step) => String(step.with?.cache ?? "true") === "false",
};

function formatActionTag(step) {
  if (step.uses === "$/.github/actions/setup-check-tool-cache") {
    return `${step.uses}[mode=${step.with?.mode ?? "restore"}]`;
  }
  if (step.uses === "$/.github/actions/lychee-offline") {
    return `${step.uses}[save-cache=${String(step.with?.["save-cache"] ?? "true")}]`;
  }
  return step.uses;
}

function inspectStepAction(step, callers) {
  if (step.uses === undefined) return [];
  if (step.uses.startsWith("$/.github/actions/")) {
    const action = parseWorkflow(readRepo(`${step.uses.slice(2)}/action.yml`));
    return action.runs.using === "composite"
      ? disallowedActions(action.runs.steps, [...callers, formatActionTag(step)])
      : [`${step.uses}: ${action.runs.using} action`];
  }
  const name = step.uses.split("@")[0];
  return Object.hasOwn(ALLOWED_ACTIONS, name) && ALLOWED_ACTIONS[name](step, callers)
    ? []
    : [`${callers.at(-1)}: ${step.name ?? step.uses}`];
}

function disallowedActions(steps, callers = ["job"]) {
  return flatten(steps).flatMap((step) => inspectStepAction(step, callers));
}

test("the repository-code job enforces read-only cache mode and restores shared tools before repository code runs", () => {
  const repoCodeJob = job("run-repo-code-checks");
  const { steps } = repoCodeJob;
  assert.equal(repoCodeJob["cache-mode"], "read");
  assert.deepEqual(disallowedActions(steps), []);
  const parallelIndex = steps.findIndex((step) => step.parallel);
  assert.ok(parallelIndex >= 0, "read-only repo-code checks run in parallel");
  const lycheeSteps = flatten(steps).filter(
    (step) => step.uses === "$/.github/actions/lychee-offline",
  );
  assert.equal(lycheeSteps.length, 1, "lychee runs once");
  assert.equal(
    String(lycheeSteps[0].with?.["save-cache"]),
    "false",
    "lychee-offline in run-repo-code-checks disables cache writes under cache-mode: read",
  );
  const toolCacheSteps = flatten(steps).filter(
    (step) => step.uses === "$/.github/actions/setup-check-tool-cache",
  );
  assert.equal(toolCacheSteps.length, 1, "tool cache only restores once");
  const toolCacheAction = parseWorkflow(
    readRepo(".github/actions/setup-check-tool-cache/action.yml"),
  );
  assert.equal(toolCacheSteps[0].with?.mode ?? toolCacheAction.inputs.mode.default, "restore");
  assert.deepEqual(
    Object.keys(checks).sort((a, b) => a.localeCompare(b)),
    ["jobs", "name", "on", "permissions"],
    "the workflow has only a name, triggers, permissions and jobs",
  );
  assert.deepEqual(
    Object.keys(repoCodeJob).sort((a, b) => a.localeCompare(b)),
    ["cache-mode", "name", "outputs", "permissions", "runs-on", "steps", "timeout-minutes"],
    "the job has only a name, runner, cache-mode, timeout, permissions, outputs and steps",
  );
  for (const step of steps.slice(0, parallelIndex)) {
    assert.equal(step.env, undefined, `${step.uses} sets no environment`);
  }
  assert.deepEqual(
    steps.slice(0, parallelIndex).map((step) => step.uses?.split("@")[0]),
    [
      "actions/checkout",
      "$/.github/actions/setup-pinned-node",
      "$/.github/actions/resolve-run-checks-options",
      "$/.github/actions/resolve-checks-trace",
      "$/.github/actions/detect-changes",
      "$/.github/actions/setup-check-tool-cache",
      "$/.github/actions/download-standards",
    ],
    "only these trusted setup actions, and no top-level run: step, come before repo-code checks",
  );
  const saveToolCache = disallowedActions([
    {
      uses: "$/.github/actions/setup-check-tool-cache",
      with: { mode: "save" },
    },
  ]);
  assert.ok(
    saveToolCache.length > 0,
    "setup-check-tool-cache mode: save is disallowed in run-repo-code-checks",
  );
  const flagged = disallowedActions([{ uses: "$/.github/actions/actionlint" }]);
  assert.ok(flagged.length > 0, "the check would notice a composite that saves");
  for (const entry of flagged) {
    assert.match(entry, /^\$\/\.github\/actions\/actionlint: /u);
  }
  const saveLychee = disallowedActions([
    {
      uses: "$/.github/actions/lychee-offline",
      with: { "save-cache": "true" },
    },
  ]);
  assert.ok(
    saveLychee.length > 0,
    "lychee-offline with save-cache: true is disallowed in run-repo-code-checks",
  );
  const nested = disallowedActions(
    [
      {
        uses: "$/.github/actions/lychee-offline",
        with: { "save-cache": "false" },
      },
    ],
    ["job", "$/.github/actions/markdownlint"],
  );
  assert.ok(nested.length > 0, "lychee's save is allowed only from the job");
  for (const entry of nested) {
    assert.match(entry, /^\$\/\.github\/actions\/install-lychee: /u);
  }
  assert.equal(
    ALLOWED_ACTIONS["actions/cache/save"]({}, [
      "job",
      "$/.github/actions/lychee-offline[save-cache=false]",
      "$/.github/actions/markdownlint",
    ]),
    false,
    "cache/save must sit inside install-lychee called directly by lychee-offline",
  );
  assert.deepEqual(
    disallowedActions([
      { name: "a", uses: "actions/cache@v5" },
      { name: "b", uses: "./local" },
      { name: "c", uses: "actions/setup-node@v6" },
      { name: "d", uses: "actions/checkout@v7", with: {} },
      { name: "e", uses: "astral-sh/setup-uv@v7", with: {} },
      { name: "f", uses: "actions/cache/save@v5" },
      { name: "g", uses: "actions/github-script@v8" },
      { name: "h", uses: "actions/setup-go@v7", with: {} },
      { parallel: [{ parallel: [{ name: "i", uses: "actions/cache@v5" }] }] },
    ]),
    ["job: a", "job: b", "job: c", "job: d", "job: e", "job: f", "job: g", "job: h", "job: i"],
    "the check would notice an action it doesn't allow",
  );
  assert.equal(
    ALLOWED_ACTIONS["actions/github-script"]({}, ["job", "$/.github/actions/markdownlint"]),
    false,
    "github-script runs only inside detect-changes and run-automation-script",
  );
  assert.equal(
    ALLOWED_ACTIONS["actions/github-script"]({}, [
      "job",
      "$/.github/actions/markdownlint",
      "$/.github/actions/detect-changes",
    ]),
    false,
    "the job itself must call detect-changes",
  );
  assert.equal(
    ALLOWED_ACTIONS["actions/github-script"]({}, [
      "job",
      "$/.github/actions/detect-changes",
      "$/.github/actions/markdownlint",
    ]),
    false,
    "github-script must sit directly inside detect-changes",
  );
});

test("each job publishes its own trace span and telemetry artifact", () => {
  const published = ["run-checks", "run-repo-code-checks"].map((name) => {
    const { steps } = job(name);
    const options = steps.find((step) => step.id === "emit-telemetry").with["options-json"];
    const field = (key) => new RegExp(`"${key}":"([a-z-]+)"`, "u").exec(options)?.[1];
    assert.equal(field("stage"), steps.find((step) => step.id === "trace").with.stage, name);
    return {
      stage: field("stage"),
      task: field("task-name"),
      artifact: /'(automation-otel-[a-z-]+)\{0\}/u.exec(options)?.[1],
      stem: /'(checks-[a-z-]*)\{0\}/u.exec(options)?.[1],
    };
  });
  assert.deepEqual(published, [
    {
      stage: "checks",
      task: "run-checks",
      artifact: "automation-otel-checks-",
      stem: "checks-",
    },
    {
      stage: "checks-repo-code",
      task: "run-repo-code-checks",
      artifact: "automation-otel-checks-repo-code-",
      stem: "checks-repo-code-",
    },
  ]);
});

test("run-checks compares with the base branch after the read-only checks, then runs the rest in order", () => {
  const { steps } = job("run-checks");
  assert.deepEqual(
    steps
      .slice(steps.findIndex((step) => step.parallel))
      .filter(
        (step) => step.parallel || (step["continue-on-error"] && step.id !== "emit-telemetry"),
      )
      .map((step) => step.id ?? step.parallel.map(({ id }) => id)),
    [
      [
        "comment_lint",
        "typos",
        "gitleaks",
        "editorconfig",
        "shellcheck",
        "actionlint",
        "exec_bit",
        "machine_specific_paths",
        "eol_renormalize",
        "comment_hygiene",
        "check_jsonschema",
        "estate_extras",
      ],
      ["max_file_lines", "policy_ratchets"],
      "configuration_schemas",
      "osv_scanner",
      "managed_files_guard",
      "zizmor_config",
      "zizmor",
      "actions_lock",
      "runner_roles",
      "workflow_policies",
      "policy_literals",
    ],
  );
});

test("the shell files that shellGlobs adds are format-checked too", () => {
  const shfmt = flatten(job("run-repo-code-checks").steps).find((step) => step.id === "shfmt");
  assert.deepEqual(shfmt.with, {
    "extra-globs": `\${{ steps.opts.outputs.shell-globs }}`,
  });
  const action = parseWorkflow(readRepo(".github/actions/check-shfmt/action.yml"));
  assert.equal(action.runs.steps[0].env.EXTRA_GLOBS, `\${{ inputs.extra-globs }}`);
});

test("each job checks out and sets up Node first, and fails when its checks fail", () => {
  for (const name of ["run-checks", "run-repo-code-checks"]) {
    const { steps } = job(name);
    assert.deepEqual(
      steps.slice(0, 2).map((step) => step.uses.split("@")[0]),
      ["actions/checkout", "$/.github/actions/setup-pinned-node"],
      name,
    );
    const enforce = steps.find((step) => step.name === "Enforce checks outcome");
    assert.equal(
      enforce?.if,
      `\${{ !cancelled() && steps.outcome.outputs.outcome != 'success' }}`,
      name,
    );
    for (const [result, expected] of [
      ['{"failureMessage":"Failed: typos."}', /::Failed: typos\.$/mu],
      ["", /::No check outcomes were recorded\. Open /u],
    ]) {
      const { status, stdout } = spawnSync("bash", ["-c", enforce.run], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, RESULT: result },
      });
      assert.equal(status, 1, name);
      assert.match(stdout, expected, name);
    }
    assert.deepEqual(enforce.env, { RESULT: `\${{ steps.outcome.outputs.result-json }}` }, name);
    assert.equal(enforce["continue-on-error"], undefined, name);
  }
});

test("the comment lint and tsc report whether they judged the code", () => {
  for (const [name, variable, id, action] of [
    ["run-checks", "COMMENT_LINT", "comment_lint", "check-comment-lint"],
    ["run-repo-code-checks", "TSC", "tsc", "check-tsc"],
  ]) {
    const payload = job(name).steps.find((step) => step.id === "stage-outcome");
    assert.equal(payload.env[variable], `\${{ steps.${id}.outcome }}`);
    assert.equal(payload.env[`${variable}_JUDGED`], `\${{ steps.${id}.outputs.judged }}`);
    const { outputs, runs } = parseWorkflow(readRepo(`.github/actions/${action}/action.yml`));
    const judging = runs.steps.at(-1);
    assert.match(judging.run, /run\.sh/u);
    assert.equal(outputs.judged.value, `\${{ steps.${judging.id}.outputs.judged }}`);
  }
});

test("run-checks keeps the trimmed shared tool cache save gate", () => {
  const save = checks.jobs["run-checks"].steps.filter(
    (step) =>
      step.uses === "$/.github/actions/setup-check-tool-cache" && step.with?.mode === "save",
  );
  assert.equal(save.length, 1);
  assert.equal(
    save[0].if,
    `\${{ always() && !cancelled() && steps.tool_cache.outputs.cache-key != '' }}`,
  );
});

function outcomeFor(jobs) {
  const expression = checks.on.workflow_call.outputs.outcome.value
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(/jobs\.([a-z-]+)\.outputs\.outcome/gu, (_, job) => JSON.stringify(jobs[job]))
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
    const staged = Object.values(steps.find((step) => step.id === "stage-outcome").env).join(" ");
    const checkIds = steps
      .filter((s) => s["continue-on-error"] && s.id !== "emit-telemetry")
      .map((s) => s.id);
    assert.ok(checkIds.length > 0, job);
    for (const id of checkIds) {
      assert.match(staged, new RegExp(`steps\\.${id}\\.outcome`, "u"), `${job}: ${id}`);
    }
    for (const [, id] of staged.matchAll(/steps\.([a-z_]+)\./gu)) {
      assert.ok(
        steps.some((step) => step.id === id),
        `${job}: ${id}`,
      );
    }
  }
  const stage = (job) => checks.jobs[job].steps.find((step) => step.id === "stage-outcome").env;
  for (const key of [
    "MARKDOWN",
    "LYCHEE_OFFLINE",
    "BIOME",
    "RUFF",
    "GOLANGCI",
    "KNIP",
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
  assert.equal(tools("repo-code-static-analysis-options-json").includes("osv-scanner"), false);
  const step = (job, id) => checks.jobs[job].steps.find((candidate) => candidate.id === id);
  assert.equal(
    step("run-checks", "osv_scanner").with["options-json"],
    `\${{ steps.opts.outputs.osv-scanner-options-json }}`,
  );
  assert.equal(
    step("run-repo-code-checks", "static_analysis").with["options-json"],
    `\${{ steps.opts.outputs.repo-code-static-analysis-options-json }}`,
  );
});

async function loadResolveOptions() {
  const mod = await import(
    pathToFileURL(
      path.join(repoRoot, ".github", "actions", "resolve-run-checks-options", "resolve.ts"),
    ).href
  );
  return mod.resolveRunChecksOptions;
}

test("the markdown step forwards resolved globs and repeats the composite default", () => {
  assert.equal(markdownAction.inputs.globs.default, BASE_GLOB);
  assert.equal(markdownStep.with.globs, `\${{ steps.opts.outputs.markdown-globs }}`);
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
  assert.deepEqual(wordSplit(forwarded), [BASE_GLOB, ...DOTFILES_EXTRA.split(" ")]);
});

test("the policies run in a private repository, or one with a runner policy file, without run-zizmor", () => {
  const step = job("run-checks").steps.find(({ id }) => id === "workflow_policies");
  for (const [zizmor, enforced, skipped, runs, policies] of [
    ["false", "runner-policy", "", true, "runner-policy"],
    ["false", "runner-policy", ",typos,zizmor,", false],
    ["false", "", "", false],
    ["true", "", "", true, ""],
    ["true", "runner-policy", "", true, ""],
    ["true", "runner-policy", ",zizmor,", false],
  ]) {
    const contexts = {
      steps: {
        opts: { outputs: { zizmor, "enforced-policies": enforced } },
        detect: { outputs: { skipped } },
      },
    };
    const name = `zizmor ${zizmor}, enforced "${enforced}", skipped "${skipped}"`;
    assert.equal(Boolean(evaluate(step.if, contexts)), runs, name);
    if (!runs) continue;
    assert.equal(evaluate(step.with.policies, contexts), policies, name);
    assert.equal(evaluate(step.with["enforced-policies"], contexts), enforced, name);
  }
});

test("workflow policies that do not finish fail the job unless every policy is advisory", () => {
  const { steps } = job("run-checks");
  const staged = steps.find((step) => step.id === "stage-outcome").env.WORKFLOW_POLICIES;
  const warning = steps.find(
    (step) => step.name === "Warn that the advisory policies did not finish",
  );
  for (const [mode, outcome, expected, warns, enforced = ""] of [
    ["advisory", "failure", "failure", false, "runner-policy"],
    ["advisory", "failure", "skipped", true],
    ["advisory", "success", "success", false],
    ["enforcing", "failure", "failure", false],
    ["enforcng", "failure", "failure", false],
    ["enforcing", "success", "success", false],
    ["advisory", "skipped", "skipped", false],
  ]) {
    const contexts = {
      steps: {
        opts: {
          outputs: { "workflow-policies": mode, "enforced-policies": enforced },
        },
        workflow_policies: { outcome },
      },
    };
    const name = `${mode} ${outcome} ${enforced}`;
    assert.equal(evaluate(staged, contexts), expected, name);
    assert.equal(evaluate(warning.if, contexts), warns, name);
  }
});

test("run-checks wires check-estate-extras in advisory auto mode without executing chezmoi", () => {
  const step = flatten(job("run-checks").steps).find(
    (candidate) => candidate.id === "estate_extras",
  );
  assert.ok(step, "run-checks.yml must wire estate_extras");
  assert.equal(step.uses, "$/.github/actions/check-estate-extras");
  assert.equal(step["continue-on-error"], true);
  assert.equal(step.with?.mode, "advisory");
  assert.equal(step.with?.checks, undefined);
});

test("every outcome a job stages reaches the evaluation, so a failure counts", async () => {
  const { stageWorkflowPayload } = await import(
    pathToFileURL(path.join(__dirname, "stage-workflow-payload.mjs")).href
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "check-outcomes-"));
  try {
    for (const [name, { steps }] of Object.entries(checks.jobs)) {
      const { env } = steps.find((step) => step.id === "stage-outcome");
      const { CONFIG_PATH, OUTCOME_PAYLOAD, ...outcomes } = env;
      assert.ok(CONFIG_PATH && OUTCOME_PAYLOAD, name);
      const payload = path.join(directory, `${name}.json`);
      stageWorkflowPayload("checks-outcome-payload", {
        ...Object.fromEntries(Object.keys(outcomes).map((key) => [key, "failure"])),
        OUTCOME_PAYLOAD: payload,
      });
      const staged = JSON.parse(fs.readFileSync(payload, "utf8")).outcomes;
      const failed = Object.values(staged).filter((o) => ["failure", "not-judged"].includes(o));
      const checkNames = Object.keys(outcomes).filter((key) => !key.endsWith("_JUDGED"));
      assert.equal(failed.length, checkNames.length, name);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
