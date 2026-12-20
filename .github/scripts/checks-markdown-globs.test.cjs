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
const flatten = (steps) =>
  steps.flatMap((step) => (step.parallel ? flatten(step.parallel) : [step]));
const markdownStep = flatten(
  checks.jobs["run-repo-code-checks"]?.steps ?? [],
).find((step) => step.id === "markdown");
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

const REPO_CODE_CHECKS = [
  "lychee_offline",
  "markdown",
  "static_analysis",
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnet_format",
];
const job = (name) => {
  assert.ok(checks.jobs[name], `run-checks.yml has no ${name} job`);
  return checks.jobs[name];
};
const ids = (name) => flatten(job(name).steps).map((step) => step.id);

test("checks that run repository code have their own job", () => {
  const repoCodeJob = job("run-repo-code-checks");
  assert.deepEqual(
    repoCodeJob.steps.map((step) => step.id ?? step.uses?.split("@")[0]),
    [
      "actions/checkout",
      "$/.github/actions/setup-pinned-node",
      "opts",
      "trace",
      "detect",
      "$/.github/actions/download-standards",
      ...REPO_CODE_CHECKS,
      "stage-outcome",
      "outcome",
      undefined,
      "emit-telemetry",
    ],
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
  assert.equal(repoCodeJob["runs-on"], job("run-checks")["runs-on"]);
  assert.equal(
    repoCodeJob["timeout-minutes"],
    job("run-checks")["timeout-minutes"],
  );
});

const ALLOWED_ACTIONS = {
  "actions/checkout": (step) =>
    String(step.with?.["persist-credentials"]) === "false",
  "actions/github-script": (_step, callers) =>
    [
      "job > $/.github/actions/detect-changes",
      "job > $/.github/actions/run-automation-script",
    ].includes(callers.join(" > ")),
  "actions/upload-artifact": () => true,
  "actions/cache/restore": () => true,
  "actions/cache/save": (_step, callers) =>
    callers.join(" > ") ===
    "job > $/.github/actions/lychee-offline > $/.github/actions/install-lychee",
  "astral-sh/setup-uv": (step) =>
    String(step.with?.["enable-cache"]) === "false",
  "actions/setup-dotnet": (step) =>
    String(step.with?.cache ?? "false") === "false",
};

function disallowedActions(steps, callers = ["job"]) {
  return flatten(steps).flatMap((step) => {
    if (step.uses === undefined) return [];
    if (step.uses.startsWith("$/.github/actions/")) {
      const action = parseWorkflow(
        readRepo(`${step.uses.slice(2)}/action.yml`),
      );
      return action.runs.using === "composite"
        ? disallowedActions(action.runs.steps, [...callers, step.uses])
        : [`${step.uses}: ${action.runs.using} action`];
    }
    const name = step.uses.split("@")[0];
    return Object.hasOwn(ALLOWED_ACTIONS, name) &&
      ALLOWED_ACTIONS[name](step, callers)
      ? []
      : [`${callers.at(-1)}: ${step.name ?? step.uses}`];
  });
}

test("the repository-code job saves only lychee's verified asset, before any repository code runs", () => {
  const repoCodeJob = job("run-repo-code-checks");
  const { steps } = repoCodeJob;
  assert.deepEqual(disallowedActions(steps), []);
  const lychee = steps.findIndex(
    (step) => step.uses === "$/.github/actions/lychee-offline",
  );
  assert.ok(lychee >= 0, "lychee runs as a top-level step of the job");
  assert.equal(
    flatten(steps).filter(
      (step) => step.uses === "$/.github/actions/lychee-offline",
    ).length,
    1,
    "lychee runs once",
  );
  assert.deepEqual(
    Object.keys(checks).sort(),
    ["jobs", "name", "on", "permissions"],
    "the workflow has only a name, triggers, permissions and jobs",
  );
  assert.deepEqual(
    Object.keys(repoCodeJob).sort(),
    ["name", "outputs", "permissions", "runs-on", "steps", "timeout-minutes"],
    "the job has only a name, runner, timeout, permissions, outputs and steps",
  );
  for (const step of steps.slice(0, lychee + 1)) {
    assert.equal(step.env, undefined, `${step.uses} sets no environment`);
  }
  assert.deepEqual(
    steps.slice(0, lychee).map((step) => step.uses?.split("@")[0]),
    [
      "actions/checkout",
      "$/.github/actions/setup-pinned-node",
      "$/.github/actions/resolve-run-checks-options",
      "$/.github/actions/run-automation-core",
      "$/.github/actions/detect-changes",
      "$/.github/actions/download-standards",
    ],
    "only these actions, and no top-level run: step, come before lychee's save",
  );
  const flagged = disallowedActions([{ uses: "$/.github/actions/actionlint" }]);
  assert.ok(
    flagged.length > 0,
    "the check would notice a composite that saves",
  );
  for (const entry of flagged) {
    assert.match(entry, /^\$\/\.github\/actions\/actionlint: /u);
  }
  const nested = disallowedActions(
    [{ uses: "$/.github/actions/lychee-offline" }],
    ["job", "$/.github/actions/markdownlint"],
  );
  assert.ok(nested.length > 0, "lychee's save is allowed only from the job");
  for (const entry of nested) {
    assert.match(entry, /^\$\/\.github\/actions\/install-lychee: /u);
  }
  assert.equal(
    ALLOWED_ACTIONS["actions/cache/save"]({}, [
      "job",
      "$/.github/actions/lychee-offline",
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
      { parallel: [{ parallel: [{ name: "h", uses: "actions/cache@v5" }] }] },
    ]),
    [
      "job: a",
      "job: b",
      "job: c",
      "job: d",
      "job: e",
      "job: f",
      "job: g",
      "job: h",
    ],
    "the check would notice an action it doesn't allow",
  );
  assert.equal(
    ALLOWED_ACTIONS["actions/github-script"]({}, [
      "job",
      "$/.github/actions/markdownlint",
    ]),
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
    const options = steps.find((step) => step.id === "emit-telemetry").with[
      "options-json"
    ];
    const field = (key) =>
      new RegExp(`"${key}":"([a-z-]+)"`, "u").exec(options)?.[1];
    assert.equal(
      field("stage"),
      steps.find((step) => step.id === "trace").with.stage,
      name,
    );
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

test("run-checks runs its own checks after the parallel group and the policy checks", () => {
  const { steps } = job("run-checks");
  assert.deepEqual(
    steps
      .slice(steps.findIndex((step) => step.parallel))
      .filter(
        (step) =>
          step.parallel ||
          (step["continue-on-error"] && step.id !== "emit-telemetry"),
      )
      .map((step) => step.id ?? "parallel"),
    [
      "parallel",
      "max_file_lines",
      "policy_ratchets",
      "osv_scanner",
      "managed_files_guard",
      "zizmor_config",
      "zizmor",
    ],
  );
});

test("each job checks out and sets up Node first, and fails when its checks fail", () => {
  for (const name of ["run-checks", "run-repo-code-checks"]) {
    const { steps } = job(name);
    assert.deepEqual(
      steps.slice(0, 2).map((step) => step.uses.split("@")[0]),
      ["actions/checkout", "$/.github/actions/setup-pinned-node"],
      name,
    );
    const enforce = steps.find(
      (step) => step.name === "Enforce checks outcome",
    );
    assert.equal(
      enforce?.if,
      `\${{ !cancelled() && steps.outcome.outputs.outcome != 'success' }}`,
      name,
    );
    assert.match(enforce.run, /exit 1$/u, name);
    assert.equal(enforce["continue-on-error"], undefined, name);
  }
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
    `\${{ always() && !cancelled() && steps.tool_cache.outputs.cache-key != '' }}`,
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
