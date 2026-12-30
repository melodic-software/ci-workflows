"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { evaluate, readAssignments } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");

function readRepo(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

const checks = parseWorkflow(readRepo(".github/workflows/run-checks.yml"));
const repoCodeChecksWorkflow = parseWorkflow(
  readRepo(".github/workflows/_run-repo-code-checks.yml"),
);
const singleChecksWorkflow = parseWorkflow(readRepo(".github/workflows/_run-checks-single.yml"));
const markdownAction = parseWorkflow(readRepo(".github/actions/markdownlint/action.yml"));
const markdownRunner = readRepo(".github/actions/markdownlint/run.sh");
const flatten = (steps) =>
  steps.flatMap((step) => (step.parallel ? flatten(step.parallel) : [step]));
const stepById = (steps, id) => flatten(steps).find((step) => step.id === id);
const markdownStep = stepById(
  repoCodeChecksWorkflow.jobs["run-repo-code-checks"]?.steps ?? [],
  "markdown",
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
const RUNNER_ROLE_EXPRESSION = `\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || (github.event.repository.visibility == 'public' && 'ubuntu-24.04-arm' || contains(inputs.runner-role, 'LIGHT') && 'ubuntu-slim' || 'ubuntu-24.04') }}`;

test("runner-role defaults to LIGHT with a BUILD opt-out and fits the small runner limit", () => {
  const runnerRoleInput = checks.on.workflow_call.inputs["runner-role"];
  assert.ok(runnerRoleInput, "run-checks.yml has no runner-role input");
  assert.equal(runnerRoleInput.type, "string");
  assert.equal(runnerRoleInput.default, DEFAULT_RUNNER_ROLE);
  assert.notEqual(runnerRoleInput.required, true);
  for (const name of ["run-checks", "run-repo-code-checks", "run-checks-single"]) {
    const targetJob = job(name);
    assert.equal(targetJob["runs-on"], RUNNER_ROLE_EXPRESSION, name);
    assert.ok(
      typeof targetJob["timeout-minutes"] === "number" &&
        targetJob["timeout-minutes"] <= SMALL_RUNNER_TIMEOUT_MINUTES,
      `${name} timeout-minutes must fit the small runner limit`,
    );
  }
  for (const [role, expectedPrivate] of [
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
        github: { event: { repository: { visibility: "public" } } },
      }),
      "ubuntu-24.04-arm",
      `${role} public fallback`,
    );
    assert.equal(
      evaluate(RUNNER_ROLE_EXPRESSION, {
        vars: {},
        inputs: { "runner-role": role },
        github: { event: { repository: { visibility: "private" } } },
      }),
      expectedPrivate,
      `${role} private fallback`,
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
];
const REPO_CODE_CHECKS = ["dotnet_format", ...REPO_CODE_PARALLEL_CHECKS, "static_analysis"];
const job = (name) => {
  if (name === "run-repo-code-checks") {
    assert.ok(repoCodeChecksWorkflow.jobs[name], `_run-repo-code-checks.yml has no ${name} job`);
    return repoCodeChecksWorkflow.jobs[name];
  }
  if (name === "run-checks-single") {
    assert.ok(singleChecksWorkflow.jobs[name], `_run-checks-single.yml has no ${name} job`);
    return singleChecksWorkflow.jobs[name];
  }
  assert.ok(checks.jobs[name], `run-checks.yml has no ${name} job`);
  return checks.jobs[name];
};

test("execution-mode routes auto/single/split cleanly while keeping cache-write jobs free of repo code", () => {
  const modeInput = checks.on.workflow_call.inputs["execution-mode"];
  assert.ok(modeInput, "run-checks.yml has no execution-mode input");
  assert.equal(modeInput.type, "string");
  assert.equal(modeInput.default, "auto");
  assert.notEqual(modeInput.required, true);

  const coreJob = checks.jobs["run-checks"];
  const splitCaller = checks.jobs["run-repo-code-checks"];
  const singleCaller = checks.jobs["run-checks-single"];
  assert.equal(splitCaller.uses, "$/.github/workflows/_run-repo-code-checks.yml");
  assert.equal(singleCaller.uses, "$/.github/workflows/_run-checks-single.yml");
  for (const caller of [splitCaller, singleCaller]) {
    assert.deepEqual(caller.permissions, {
      contents: "read",
      "pull-requests": "read",
    });
  }

  for (const [executionMode, runnerRole, eventName, expectedSingle] of [
    ["auto", "LIGHT", "pull_request", true],
    ["auto", "LIGHT", "merge_group", true],
    ["auto", "LIGHT", "schedule", false],
    ["auto", "LIGHT", "push", false],
    ["auto", "LIGHT", "workflow_dispatch", false],
    ["auto", "BUILD", "pull_request", false],
    ["auto", "HOSTED_LIGHT", "pull_request", false],
    ["single", "BUILD", "pull_request", true],
    ["single", "LIGHT", "schedule", true],
    ["split", "LIGHT", "pull_request", false],
    ["split", "BUILD", "pull_request", false],
    ["invalid", "LIGHT", "pull_request", false],
  ]) {
    const ctx = {
      inputs: { "execution-mode": executionMode, "runner-role": runnerRole },
      github: { event_name: eventName },
    };
    const runsSingle = Boolean(evaluate(singleCaller.if, ctx));
    const runsCore = Boolean(evaluate(coreJob.if, ctx));
    const runsSplit = Boolean(evaluate(splitCaller.if, ctx));
    assert.equal(
      runsSingle,
      expectedSingle,
      `single mode for ${executionMode}/${runnerRole}/${eventName}`,
    );
    assert.equal(
      runsCore,
      !expectedSingle,
      `core job for ${executionMode}/${runnerRole}/${eventName}`,
    );
    assert.equal(
      runsSplit,
      !expectedSingle,
      `split repo-code job for ${executionMode}/${runnerRole}/${eventName}`,
    );
  }

  const coreSteps = flatten(coreJob.steps);
  for (const id of REPO_CODE_CHECKS) {
    assert.equal(
      coreSteps.some((step) => step.id === id),
      false,
      `cache-writing run-checks job must never run repository-code check ${id}`,
    );
  }

  const singleJob = job("run-checks-single");
  assert.equal(singleJob["cache-mode"], "read");
  assert.equal(String(singleJob.env?.SAVE_CACHE), "false");
  const enforceCoreIndex = singleJob.steps.findIndex(
    (step) => step.name === "Enforce core checks outcome",
  );
  assert.ok(
    enforceCoreIndex >= 0,
    "run-checks-single must enforce core check outcomes before running repo code",
  );
  const beforeRepoCode = flatten(singleJob.steps.slice(0, enforceCoreIndex + 1));
  const afterCoreEnforceSteps = singleJob.steps.slice(enforceCoreIndex + 1);
  assert.deepEqual(
    disallowedActions(afterCoreEnforceSteps),
    [],
    "steps after core enforcement in run-checks-single must obey the read-only repo-code allowlist",
  );
  const afterCoreEnforce = flatten(afterCoreEnforceSteps);
  for (const id of REPO_CODE_CHECKS) {
    assert.equal(
      beforeRepoCode.some((step) => step.id === id),
      false,
      `${id} must not run before core outcomes are enforced in run-checks-single`,
    );
    assert.ok(
      afterCoreEnforce.some((step) => step.id === id),
      `${id} must run after core outcomes are enforced in run-checks-single`,
    );
  }
  assert.equal(
    singleJob.outputs.outcome,
    `\${{ steps.core_outcome.outputs.outcome == 'success' && steps.outcome.outputs.outcome == 'success' && 'success' || 'failure' }}`,
  );
});

test("checks that run repository code have their own split job", () => {
  const repoCodeJob = job("run-repo-code-checks");
  assert.deepEqual(
    repoCodeJob.steps.map((step) =>
      step.parallel ? "parallel" : (step.id ?? step.uses?.split("@")[0]),
    ),
    [
      "$/.github/actions/check-checkout-target",
      "actions/checkout",
      "$/.github/actions/setup-pinned-node",
      "detect",
      "parallel",
      "parallel",
      "shared_files",
      "dotnet_format",
      "parallel",
      "static_analysis",
      "stage-outcome",
      "outcome",
      undefined,
      "emit-telemetry",
    ],
  );
  const parallelStep = repoCodeJob.steps.find((step) =>
    step.parallel?.some((sub) => sub["continue-on-error"]),
  );
  assert.deepEqual(
    parallelStep.parallel.map((step) => step.id),
    REPO_CODE_PARALLEL_CHECKS,
  );
  assert.equal(repoCodeJob["cache-mode"], "read");
  assert.equal(repoCodeJob.needs, undefined, "the job doesn't wait");
  assert.equal(repoCodeJob.if, undefined, "the split helper job always runs when called");
  assert.deepEqual(repoCodeJob.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  assert.equal(repoCodeJob["runs-on"], job("run-checks")["runs-on"]);
  assert.equal(repoCodeJob["timeout-minutes"], job("run-checks")["timeout-minutes"]);
});

test("all check jobs add the shipped path filters to the caller's", () => {
  for (const id of ["run-checks", "run-repo-code-checks", "run-checks-single"]) {
    const detect = stepById(job(id).steps, "detect");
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
  const options = (id) => stepById(job("run-checks").steps, id).with;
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
  const firstCheckIndex = steps.findIndex((step) => step.id === REPO_CODE_CHECKS[0]);
  assert.ok(firstCheckIndex >= 0, "the first repo-code check runs separately");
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
  const setupSteps = flatten(steps.slice(0, firstCheckIndex));
  for (const step of setupSteps) {
    assert.equal(step.env, undefined, `${step.uses} sets no environment`);
  }
  assert.deepEqual(
    setupSteps.map((step) => step.uses?.split("@")[0]),
    [
      "$/.github/actions/check-checkout-target",
      "actions/checkout",
      "$/.github/actions/setup-pinned-node",
      "$/.github/actions/detect-changes",
      "$/.github/actions/resolve-run-checks-options",
      "$/.github/actions/setup-check-tool-cache",
      "$/.github/actions/resolve-checks-trace",
      "$/.github/actions/download-standards",
      "$/.github/actions/download-shared-files",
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
  const published = ["run-checks", "run-repo-code-checks", "run-checks-single"].map((name) => {
    const { steps } = job(name);
    const options = stepById(steps, "emit-telemetry").with["options-json"];
    const field = (key) => new RegExp(`"${key}":"([a-z-]+)"`, "u").exec(options)?.[1];
    assert.equal(field("stage"), stepById(steps, "trace").with.stage, name);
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
    {
      stage: "checks",
      task: "run-checks-single",
      artifact: "automation-otel-checks-single-",
      stem: "checks-single-",
    },
  ]);
});

const CORE_CHECK_ORDER = [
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
    "estate_extras",
  ],
  ["max_file_lines", "policy_ratchets", "zizmor_config"],
  "adr_history",
  [
    "configuration_schemas",
    "zizmor",
    "actions_lock",
    "runner_roles",
    "workflow_policies",
    "policy_literals",
    "glossary_policy",
    "adr_policy",
    "language_coverage",
  ],
  "osv_scanner",
  "managed_files_guard",
];

test("run-checks compares with the base branch after the read-only checks, then runs the rest in order", () => {
  const orderedIds = (name) => {
    const { steps } = job(name);
    return steps
      .filter((step) =>
        step.parallel
          ? step.parallel.some((sub) => sub["continue-on-error"])
          : step["continue-on-error"] && step.id !== "emit-telemetry",
      )
      .map((step) => step.id ?? step.parallel.map(({ id }) => id));
  };
  assert.deepEqual(orderedIds("run-checks"), CORE_CHECK_ORDER);
  assert.deepEqual(orderedIds("run-checks-single"), [
    [
      "gitleaks",
      "typos",
      "editorconfig",
      "comment_lint",
      "shellcheck",
      "actionlint",
      "estate_extras",
    ],
    ["exec_bit", "machine_specific_paths", "eol_renormalize", "comment_hygiene"],
    ...CORE_CHECK_ORDER.slice(1),
    "dotnet_format",
    REPO_CODE_PARALLEL_CHECKS,
    "static_analysis",
  ]);
  for (const name of ["run-checks", "run-repo-code-checks", "run-checks-single"]) {
    const setupWaves = job(name)
      .steps.slice(3, 6)
      .map((step) => step.id ?? step.parallel.map(({ id }) => id));
    assert.deepEqual(
      setupWaves,
      ["detect", ["opts", "tool_cache"], ["trace", "standards"]],
      `${name} setup waves`,
    );
  }
});

test("run-checks-single keeps exact step parity with split run-checks and run-repo-code-checks", () => {
  const indexCheckSteps = (name) =>
    new Map(
      flatten(job(name).steps)
        .filter((step) => step["continue-on-error"] && step.id !== "emit-telemetry")
        .map((step) => [step.id, step]),
    );
  const coreSplit = indexCheckSteps("run-checks");
  const repoSplit = indexCheckSteps("run-repo-code-checks");
  const single = indexCheckSteps("run-checks-single");
  const expectedIds = [...coreSplit.keys(), ...repoSplit.keys()].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(
    [...single.keys()].sort((a, b) => a.localeCompare(b)),
    expectedIds,
  );

  for (const [id, expectedStep] of coreSplit) {
    assert.deepEqual(single.get(id), expectedStep, `core step parity: ${id}`);
  }
  for (const [id, expectedStep] of repoSplit) {
    const expected =
      id === "static_analysis" ? { ...expectedStep, if: `\${{ success() }}` } : expectedStep;
    assert.deepEqual(single.get(id), expected, `repo-code step parity: ${id}`);
  }
  for (const stageId of ["stage-outcome", "outcome"]) {
    assert.equal(
      stepById(job("run-checks-single").steps, stageId).if,
      `\${{ success() }}`,
      `run-checks-single:${stageId} skips cleanly when core enforcement stops early`,
    );
  }
});

test("the shell files that shellGlobs adds are format-checked too", () => {
  const shfmt = stepById(job("run-repo-code-checks").steps, "shfmt");
  assert.deepEqual(shfmt.with, {
    "extra-globs": `\${{ steps.opts.outputs.shell-globs }}`,
  });
  const action = parseWorkflow(readRepo(".github/actions/check-shfmt/action.yml"));
  assert.equal(action.runs.steps[0].env.EXTRA_GLOBS, `\${{ inputs.extra-globs }}`);
});

test("each job checks its target, checks out and sets up Node first, and fails when its checks fail", () => {
  for (const name of ["run-checks", "run-repo-code-checks", "run-checks-single"]) {
    const { steps } = job(name);
    assert.deepEqual(
      steps.slice(0, 3).map((step) => step.uses.split("@")[0]),
      [
        "$/.github/actions/check-checkout-target",
        "actions/checkout",
        "$/.github/actions/setup-pinned-node",
      ],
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
  return evaluate(checks.on.workflow_call.outputs.outcome.value, { jobs });
}

test("the workflow outcome is success when both split jobs pass or the single job passes", () => {
  const skipped = { result: "skipped", outputs: {} };
  for (const [main, repoCode, single, expected] of [
    [
      { result: "success", outputs: { outcome: "success" } },
      { result: "success", outputs: { outcome: "success" } },
      skipped,
      "success",
    ],
    [
      { result: "success", outputs: { outcome: "success" } },
      { result: "failure", outputs: { outcome: "failure" } },
      skipped,
      "failure",
    ],
    [
      { result: "failure", outputs: { outcome: "failure" } },
      { result: "success", outputs: { outcome: "success" } },
      skipped,
      "failure",
    ],
    [
      { result: "success", outputs: { outcome: "" } },
      { result: "success", outputs: { outcome: "success" } },
      skipped,
      "failure",
    ],
    [skipped, skipped, { result: "success", outputs: { outcome: "success" } }, "success"],
    [skipped, skipped, { result: "failure", outputs: { outcome: "failure" } }, "failure"],
    [skipped, skipped, { result: "success", outputs: { outcome: "" } }, "failure"],
    [skipped, skipped, skipped, "failure"],
  ]) {
    assert.equal(
      outcomeFor({
        "run-checks": main,
        "run-repo-code-checks": repoCode,
        "run-checks-single": single,
        "check-late-hold": skipped,
      }),
      expected,
      JSON.stringify([main, repoCode, single]),
    );
  }
});

const computedOutcomes = (name, stageId = "stage-outcome") =>
  readAssignments(stepById(job(name).steps, stageId).with["computed-outcomes"]);

test("each job stages only outcomes of its own steps", () => {
  for (const [name, stageId] of [
    ["run-checks", "stage-outcome"],
    ["run-repo-code-checks", "stage-outcome"],
    ["run-checks-single", "stage-core-outcome"],
    ["run-checks-single", "stage-outcome"],
  ]) {
    const steps = flatten(job(name).steps);
    const staged = Object.values(computedOutcomes(name, stageId)).join(" ");
    for (const [, id] of staged.matchAll(/steps\.([a-z_]+)\./gu)) {
      assert.ok(
        steps.some((step) => step.id === id),
        `${name}:${stageId}: ${id}`,
      );
    }
  }
  for (const key of [
    "biome",
    "ruff",
    "golangci",
    "knip",
    "ast-grep",
    "ty",
    "hadolint",
    "yamllint",
    "tombi",
    "gdscript",
    "sqruff",
    "jq",
    "gltf",
  ]) {
    assert.equal(computedOutcomes("run-checks")[key], undefined, key);
    assert.equal(computedOutcomes("run-checks-single", "stage-core-outcome")[key], undefined, key);
    assert.notEqual(computedOutcomes("run-repo-code-checks")[key], undefined, key);
    assert.notEqual(computedOutcomes("run-checks-single")[key], undefined, key);
  }
  assert.equal(computedOutcomes("run-repo-code-checks")["osv-scanner"], undefined);
  assert.match(
    computedOutcomes("run-checks")["osv-scanner"],
    /steps\.osv_scanner\.outputs\.osv-scanner-outcome/u,
  );
  assert.match(
    computedOutcomes("run-checks-single", "stage-core-outcome")["osv-scanner"],
    /steps\.osv_scanner\.outputs\.osv-scanner-outcome/u,
  );
  assert.match(
    computedOutcomes("run-checks-single")["osv-scanner"],
    /steps\.osv_scanner\.outputs\.osv-scanner-outcome/u,
  );
});

test("the dependency scan runs in run-checks and the other static-analysis tools with repository code", async () => {
  const resolve = await loadResolveOptions();
  const out = resolve({ rootDir: repoRoot, optionsJson: "{}" });
  const tools = (key) => JSON.parse(out[key]).tools.split(",");
  assert.deepEqual(tools("osv-scanner-options-json"), ["osv-scanner"]);
  assert.equal(tools("repo-code-static-analysis-options-json").includes("osv-scanner"), false);
  assert.equal(
    stepById(job("run-checks").steps, "osv_scanner").with["options-json"],
    `\${{ steps.opts.outputs.osv-scanner-options-json }}`,
  );
  assert.equal(
    stepById(job("run-repo-code-checks").steps, "static_analysis").with["options-json"],
    `\${{ steps.opts.outputs.repo-code-static-analysis-options-json }}`,
  );
});

async function loadResolveOptions() {
  return (await import("../actions/resolve-run-checks-options/resolve.ts")).resolveRunChecksOptions;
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

test("the policies run in a private repository, or one with a runner policy file, without the workflow audit", () => {
  const step = stepById(job("run-checks").steps, "workflow_policies");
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
  const staged = computedOutcomes("run-checks")["workflow-policies"];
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

test("run-checks blocks on the estate extras, leaves SQL to the static analysis, and does not execute chezmoi", () => {
  for (const name of ["run-checks", "run-checks-single"]) {
    const step = stepById(job(name).steps, "estate_extras");
    assert.ok(step, `${name} must wire estate_extras`);
    assert.equal(step.uses, "$/.github/actions/check-estate-extras");
    assert.equal(step["continue-on-error"], true);
    assert.deepEqual(step.with, { checks: "awk,systemd" });
  }
});

test("every step that may fail reaches the evaluation, so its failure counts", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const directory = makeTemporaryDirectory("check-outcomes-");
  for (const name of ["run-checks", "run-repo-code-checks", "run-checks-single"]) {
    const { steps } = job(name);
    const stage = stepById(steps, "stage-outcome");
    assert.equal(stage.with.steps, `\${{ toJSON(steps) }}`, name);
    const payload = path.join(directory, `${name}.json`);
    const checkSteps = flatten(steps).filter(
      (step) => step["continue-on-error"] && step.id !== "emit-telemetry",
    );
    for (const { id } of checkSteps) {
      const contexts = {
        steps: {
          opts: { outcome: "success" },
          [id]: { outcome: "failure", outputs: {} },
        },
      };
      stageWorkflowPayload("checks-outcome-payload", {
        COMPUTED_OUTCOMES: Object.entries(computedOutcomes(name))
          .map(([check, value]) => `${check}=${evaluate(value, contexts) ?? ""}`)
          .join("\n"),
        STEPS: JSON.stringify(contexts.steps),
        OUTCOME_PAYLOAD: payload,
      });
      const { outcomes } = JSON.parse(fs.readFileSync(payload, "utf8"));
      assert.ok(Object.values(outcomes).includes("failure"), `${name}: ${id}`);
    }
  }
});
