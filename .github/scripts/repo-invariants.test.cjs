"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { sharedWorkflowPath } = require("#automation-core/code-hosting");
const {
  ACTIONS_DIR,
  MODULE_EXT_SET,
  REPO_ROOT,
  SCRIPTS_DIR,
  TEST_FILE_RE,
  collectTransitiveLocalModules,
  extractModuleSpecifiers,
  listGithubJsTsFiles,
  resolveLocalModuleTarget,
  stripJsComments,
  walkFiles,
} = require("./github-module-graph.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

const FULL_SHA_REF = /@[0-9a-f]{40}$/u;
const ADVISORY_LANE_PATTERN = /(?:^|[-/])(?:review-pull-request|claude|review)(?:[-/]|$)/iu;
const CANONICAL_GUARD_DIRS = new Map([
  ["check-heading-cites.sh", ".github/actions/check-markdown-references"],
  ["check-exec-bit.sh", ".github/actions/check-exec-bit"],
  ["check-machine-specific-paths.sh", ".github/actions/check-machine-paths"],
  ["scan-tree.sh", ".github/actions/check-comment-markers"],
]);

function listWorkflowFiles() {
  return fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .map((f) => path.join(WORKFLOWS_DIR, f));
}

function listActionFiles() {
  return walkFiles(ACTIONS_DIR, { skipDirs: new Set(["node_modules", ".git", "fixtures"]) }).filter(
    (f) => path.basename(f) === "action.yml",
  );
}

function readYaml(file) {
  return parseWorkflow(fs.readFileSync(file, "utf8"));
}

function listUses(steps) {
  return flattenSteps(steps)
    .map((step) => String(step?.uses || ""))
    .filter((ref) => ref !== "");
}

function listJobs() {
  return listWorkflowFiles().flatMap((file) =>
    Object.entries(readYaml(file).jobs ?? {}).map(([jobId, job]) => ({
      id: `${path.relative(REPO_ROOT, file)}#${jobId}`,
      jobId,
      job,
    })),
  );
}

const actionTextsByUses = new Map();
function actionTexts({ uses }) {
  if (!String(uses ?? "").startsWith("$/")) return [];
  if (!actionTextsByUses.has(uses)) {
    actionTextsByUses.set(
      uses,
      walkFiles(path.join(REPO_ROOT, uses.replace("$/", "")))
        .filter((file) => /(?:action\.yml|\.sh)$/u.test(file))
        .map((file) => fs.readFileSync(file, "utf8")),
    );
  }
  return actionTextsByUses.get(uses);
}

function isPinnedUses(ref) {
  return ref.startsWith("./") || ref.startsWith("$/") || FULL_SHA_REF.test(ref);
}

// https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/troubleshooting-rules#concurrency
test("workflows that an organization ruleset can require never cancel a run in progress", () => {
  for (const name of ["pr-check-contract.yml", "pr-verify-branch-origin.yml"]) {
    const { concurrency } = readYaml(path.join(WORKFLOWS_DIR, name));
    assert.equal(concurrency["cancel-in-progress"], false, name);
  }
});

test("organization required branch-origin workflow stays on hosted light runner", () => {
  const { jobs } = readYaml(path.join(WORKFLOWS_DIR, "pr-verify-branch-origin.yml"));
  assert.equal(
    jobs["verify-branch-origin"]["runs-on"],
    `\${{ vars.RUNNER_ROLE_HOSTED_LIGHT || 'ubuntu-slim' }}`,
  );
});

test("Claude and automation review lanes stay advisory and never gate CI Status", () => {
  const ciStatusJobs = listJobs().filter(
    ({ jobId, job }) => jobId === "ci-status" || job.name === "CI Status",
  );
  for (const { id, job } of ciStatusJobs) {
    for (const dep of [job.needs ?? []].flat()) {
      assert.doesNotMatch(
        String(dep),
        ADVISORY_LANE_PATTERN,
        `${id} must not gate on advisory lane "${dep}"`,
      );
    }
  }
  assert.deepEqual(
    ciStatusJobs.map(({ id }) => id),
    [".github/workflows/pr-require-checks.yml#ci-status"],
    "expected exactly one CI Status gateway job across workflows",
  );
});

test("every composite action input is self-documented in action.yml", () => {
  const actions = listActionFiles();
  assert.ok(actions.length > 0, "expected composite actions under .github/actions");
  for (const actionPath of actions) {
    const rel = path.relative(REPO_ROOT, actionPath);
    const doc = readYaml(actionPath);
    for (const [inputName, inputDef] of Object.entries(doc.inputs ?? {})) {
      assert.equal(
        typeof inputDef?.description === "string" && inputDef.description.trim().length > 0,
        true,
        `${rel}: input "${inputName}" must carry a non-empty description`,
      );
    }
  }
});

test("guard actions are the sole implementation of their guards", () => {
  const roots = [path.join(REPO_ROOT, ".github"), path.join(REPO_ROOT, "packages")];
  for (const root of roots) {
    for (const file of walkFiles(root)) {
      const base = path.basename(file);
      const expectedDir = CANONICAL_GUARD_DIRS.get(base);
      if (!expectedDir) continue;
      const relDir = path.relative(REPO_ROOT, path.dirname(file)).replaceAll("\\", "/");
      assert.equal(
        relDir,
        expectedDir,
        `duplicate guard driver ${path.relative(REPO_ROOT, file)}; canonical home is ${expectedDir}`,
      );
    }
  }
});

test("fixtures/ holds only contract test fixtures, never standards policy mirrors", () => {
  for (const file of walkFiles(FIXTURES_DIR)) {
    const rel = path.relative(REPO_ROOT, file);
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      text,
      /SYNC-MANAGED FILE/u,
      `${rel} must not mirror a standards sync-managed file under fixtures/`,
    );
    assert.notEqual(
      path.basename(file),
      "trusted-actors.json",
      `${rel} must not mirror standards trusted-actors.json`,
    );
  }
});

test("run-checks.yml routes checks between split and read-only single execution modes", () => {
  const checksDoc = readYaml(path.join(WORKFLOWS_DIR, "run-checks.yml"));
  const jobIds = Object.keys(checksDoc.jobs ?? {});
  assert.deepEqual(
    jobIds,
    ["run-checks", "run-repo-code-checks", "run-checks-single", "check-late-hold"],
    "run-checks.yml keeps cache-writing core checks separate from repo-code jobs and routes single mode to cache-mode: read",
  );
});

const IN_OWN_ORGANIZATION = "github.repository_owner == 'melodic-software'";
const NEEDS_STANDARDS = `steps.opts.outputs.needs-standards == 'true' || ${IN_OWN_ORGANIZATION}`;
const STANDARDS_GATES = {
  "run-checks": NEEDS_STANDARDS,
  "run-repo-code-checks": "steps.opts.outputs.repo-code-needs-standards == 'true'",
  "run-checks-single": NEEDS_STANDARDS,
};

test("run-checks.yml downloads standards before every check that reads it", async () => {
  const checkJobs = {
    "run-checks": readYaml(path.join(WORKFLOWS_DIR, "run-checks.yml")).jobs["run-checks"],
    "run-repo-code-checks": readYaml(path.join(WORKFLOWS_DIR, "_run-repo-code-checks.yml")).jobs[
      "run-repo-code-checks"
    ],
    "run-checks-single": readYaml(path.join(WORKFLOWS_DIR, "_run-checks-single.yml")).jobs[
      "run-checks-single"
    ],
  };
  const { REPO_CODE_CHECKS, STANDARDS_READING_CHECKS } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "resolve-run-checks-options", "resolve.ts")).href
  );
  const ownDownloads = {};
  let preWarmed = 0;
  for (const [job, gate] of Object.entries(STANDARDS_GATES)) {
    const found = standardsReaders(checkJobs[job].steps, gate);
    ownDownloads[job] = found.ownDownload;
    preWarmed += found.needPreWarm.length;
    for (const { name, if: condition } of found.needPreWarm) {
      if (condition?.includes(IN_OWN_ORGANIZATION) && gate.includes(IN_OWN_ORGANIZATION)) continue;
      const match = /\bsteps\.opts\.outputs\.([a-z-]+) == 'true' &&/u.exec(condition ?? "");
      assert.ok(match, `${name} names no resolved option in its condition`);
      const [, optionName] = match;
      assert.ok(
        STANDARDS_READING_CHECKS.includes(optionName),
        `${name} (${optionName}) must be tracked by STANDARDS_READING_CHECKS`,
      );
      if (job !== "run-checks-single") {
        assert.equal(
          REPO_CODE_CHECKS.includes(optionName),
          job === "run-repo-code-checks",
          `${name} (${optionName}) must match ${job}'s standards pre-warm gate`,
        );
      }
    }
  }
  assert.deepEqual(
    ownDownloads,
    {
      "run-checks": [
        "comment_lint",
        "machine_specific_paths",
        "comment_hygiene",
        "max_file_lines",
        "policy_ratchets",
        "workflow_policies",
        "policy_literals",
        "glossary_policy",
        "adr_policy",
        "language_coverage",
        "osv_scanner",
      ],
      "run-repo-code-checks": ["shared_files", "psscriptanalyzer", "static_analysis"],
      "run-checks-single": [
        "comment_lint",
        "machine_specific_paths",
        "comment_hygiene",
        "max_file_lines",
        "policy_ratchets",
        "workflow_policies",
        "policy_literals",
        "glossary_policy",
        "adr_policy",
        "language_coverage",
        "osv_scanner",
        "shared_files",
        "psscriptanalyzer",
        "static_analysis",
      ],
    },
    "checks that start their own download are found",
  );
  assert.ok(preWarmed >= 7, "the checks that read standards are found");
});

function standardsReaders(steps, downloadCondition) {
  const waveOf = (predicate) =>
    steps.findIndex((entry) => (entry?.parallel ?? [entry]).some(predicate));
  const findStep = (predicate) => flattenSteps(steps).find(predicate);
  const downloadAt = waveOf((s) => s.uses === "$/.github/actions/download-standards");
  assert.notEqual(downloadAt, -1);
  const downloadStep = findStep((s) => s.uses === "$/.github/actions/download-standards");
  const downloadsItself = (step) =>
    actionTexts(step).some((text) =>
      /^\s*uses: \$\/\.github\/actions\/download-standards\s*$/mu.test(text),
    );
  const readsStandards = (step) =>
    step.uses !== "$/.github/actions/download-standards" &&
    (downloadsItself(step) ||
      step.with?.["standards-root"] === `\${{ steps.standards.outputs.path }}` ||
      actionTexts(step).some((text) => text.includes("/download-standards/")));
  assert.deepEqual(
    flattenSteps(steps.slice(0, downloadAt + 1))
      .filter(readsStandards)
      .map((step) => [step.id, downloadsItself(step)]),
    [["opts", true]],
    "only the resolver reads standards before the pre-warm, and it downloads them itself",
  );
  const readers = flattenSteps(steps.slice(downloadAt + 1)).filter(readsStandards);
  const gateAt = waveOf((s) => s.id === "opts");
  const gate = findStep((s) => s.id === "opts");
  assert.ok(gate, "the resolve-run-checks-options step exists");
  assert.equal(gate.uses, "$/.github/actions/resolve-run-checks-options");
  assert.equal(downloadStep.if, `\${{ ${downloadCondition} }}`);
  assert.ok(gateAt >= 0 && gateAt < downloadAt);
  return {
    ownDownload: readers.filter(downloadsItself).map((step) => step.id),
    needPreWarm: readers.filter((step) => !downloadsItself(step)),
  };
}

test("run-checks.yml pre-warms standards in each job exactly when a check of that job that reads it is on", async () => {
  const { REPO_CODE_CHECKS, resolveRunChecksOptions, STANDARDS_READING_CHECKS } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "resolve-run-checks-options", "resolve.ts")).href
  );
  const { CHECK_DEFAULTS_FIXTURE: checkDefaults } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "resolve-run-checks-options", "check-defaults-fixture.ts"))
      .href
  );
  assert.ok(STANDARDS_READING_CHECKS.length >= 7);
  const dir = makeTemporaryDirectory("standards-gate-");
  const allOff = Object.fromEntries(STANDARDS_READING_CHECKS.map((name) => [name, false]));
  const needed = (on) => {
    const opts = { ...allOff };
    for (const name of on) opts[name] = true;
    const optionsJson = JSON.stringify(opts);
    const out = resolveRunChecksOptions({ checkDefaults, rootDir: dir, optionsJson });
    return {
      "run-checks": out["needs-standards"],
      "run-repo-code-checks": out["repo-code-needs-standards"],
    };
  };
  assert.deepEqual(needed([]), { "run-checks": "false", "run-repo-code-checks": "false" });
  for (const name of STANDARDS_READING_CHECKS) {
    const inRepoCodeJob = REPO_CODE_CHECKS.includes(name);
    assert.deepEqual(
      needed([name]),
      { "run-checks": String(!inRepoCodeJob), "run-repo-code-checks": String(inRepoCodeJob) },
      name,
    );
  }
  assert.deepEqual(needed(STANDARDS_READING_CHECKS), {
    "run-checks": "true",
    "run-repo-code-checks": "true",
  });
  for (const name of STANDARDS_READING_CHECKS) {
    const out = resolveRunChecksOptions({
      checkDefaults,
      rootDir: dir,
      optionsJson: JSON.stringify({ ...allOff, [name]: true }),
      executionMode: "single",
    });
    assert.equal(out["needs-standards"], "true", `${name} in single mode`);
  }
  assert.throws(
    () => resolveRunChecksOptions({ checkDefaults, rootDir: dir, executionMode: "invalid" }),
    /execution-mode must be single or split/u,
  );
});

test("external uses require a commit pin except for approved shared workflow calls", () => {
  const jobs = listJobs();
  const actionFiles = listActionFiles();
  assert.ok(jobs.length > 0, "expected at least one workflow job");
  assert.ok(actionFiles.length > 0, "expected at least one action file");
  for (const { id, job } of jobs) {
    const ref = String(job.uses || "");
    assert.ok(
      ref === "" || isPinnedUses(ref) || sharedWorkflowPath(ref),
      `${id} uses unpinned ref "${ref}"`,
    );
  }
  const stepLists = [
    ...jobs.map(({ id, job }) => [id, job.steps]),
    ...actionFiles.map((file) => [path.relative(REPO_ROOT, file), readYaml(file).runs?.steps]),
  ];
  for (const [id, steps] of stepLists) {
    for (const ref of listUses(steps)) {
      assert.equal(isPinnedUses(ref), true, `${id} step uses unpinned ref "${ref}"`);
    }
  }
});

test("composite actions install Node only through setup-pinned-node", () => {
  const offenders = fs
    .readdirSync(ACTIONS_DIR, { recursive: true })
    .filter((file) => path.basename(file) === "action.yml")
    .filter((file) =>
      fs.readFileSync(path.join(ACTIONS_DIR, file), "utf8").includes("uses: actions/setup-node@"),
    );
  assert.deepEqual(
    offenders,
    [],
    "actions/setup-node overwrites the tool cache without the lock of setup-pinned-node, so a parallel step that runs node fails with 'Text file busy'. Fix: use $/.github/actions/setup-pinned-node. Not a fix: running the steps one after the other.",
  );
});

test("every composite action run: step declares an explicit shell", () => {
  const actionFiles = listActionFiles();
  assert.ok(actionFiles.length > 0, "expected at least one action file");
  for (const actionPath of actionFiles) {
    const rel = path.relative(REPO_ROOT, actionPath);
    const doc = readYaml(actionPath);
    const steps = flattenSteps(doc.runs?.steps);
    for (const step of steps) {
      if (!step?.run) continue;
      assert.equal(
        typeof step.shell === "string" && step.shell.trim().length > 0,
        true,
        `${rel}: run step "${step.name ?? "<unnamed>"}" must declare an explicit shell`,
      );
    }
  }
});

test("shadow docs/reference/ stays absent", () => {
  const referenceDir = path.join(REPO_ROOT, "docs", "reference");
  const referenceDocs = fs.existsSync(referenceDir)
    ? walkFiles(referenceDir).filter((f) => f.endsWith(".md"))
    : [];
  assert.deepEqual(
    referenceDocs,
    [],
    "docs/reference/ must stay empty; document action/workflow inputs inline in YAML",
  );
});

test("no cross-boundary deep parent traversals in .github/ or packages/", () => {
  const deepParentRe = /(?:\.\.[\\/]){3,}/u;
  const skipDirs = new Set(["node_modules", ".git", "fixtures"]);
  const violations = [];
  for (const dir of [path.join(REPO_ROOT, ".github"), path.join(REPO_ROOT, "packages")]) {
    for (const file of walkFiles(dir, { skipDirs })) {
      const text = fs.readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/u);
      for (let i = 0; i < lines.length; i += 1) {
        if (deepParentRe.test(lines[i])) {
          violations.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${lines[i].trim()}`);
        }
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `deep parent traversals found; use package.json imports, marker lookup, or canonical URIs:\n${violations.join("\n")}`,
  );
});

test("each job runs the static analysis with the resolved options and the configuration file", () => {
  const callOptions = readYaml(path.join(WORKFLOWS_DIR, "run-checks.yml")).on.workflow_call.inputs[
    "options-json"
  ];
  assert.equal(callOptions?.type, "string");
  assert.equal(callOptions.default, "{}");
  for (const [file, job, id, output] of [
    ["run-checks.yml", "run-checks", "osv_scanner", "osv-scanner-options-json"],
    [
      "_run-repo-code-checks.yml",
      "run-repo-code-checks",
      "static_analysis",
      "repo-code-static-analysis-options-json",
    ],
    ["_run-checks-single.yml", "run-checks-single", "osv_scanner", "osv-scanner-options-json"],
    [
      "_run-checks-single.yml",
      "run-checks-single",
      "static_analysis",
      "repo-code-static-analysis-options-json",
    ],
  ]) {
    const steps = flattenSteps(readYaml(path.join(WORKFLOWS_DIR, file)).jobs[job].steps);
    const opts = steps.find((step) => step.id === "opts");
    assert.equal(opts?.uses, "$/.github/actions/resolve-run-checks-options", job);
    const analysis = steps.find((step) => step.id === id);
    assert.equal(analysis?.uses, "$/.github/actions/check-static-analysis", `${job}: ${id}`);
    assert.equal(analysis.with["options-json"], `\${{ steps.opts.outputs.${output} }}`);
    assert.equal(analysis.env.CONFIG_PATH, `\${{ steps.opts.outputs.config-path }}`);
    assert.equal(analysis.env.DETECT_RESULTS, `\${{ steps.detect.outputs.results || '{}' }}`);
  }
});

test("no workflow grants a write permission to all of its jobs", () => {
  for (const file of listWorkflowFiles()) {
    const { permissions } = readYaml(file);
    const scopes =
      typeof permissions === "string" ? [permissions] : Object.values(permissions ?? {});
    assert.ok(
      permissions !== undefined && !scopes.some((access) => access.startsWith("write")),
      `${path.relative(REPO_ROOT, file)}: the top-level permissions block is missing or grants write to every job. Fix: set it to {} and grant each scope on the job that uses it. Not a fix: moving the write to a job that does not need it.`,
    );
  }
});

test("internal helper workflows (_*.yml) never request OIDC id-token: write or invoke request-lane-token", () => {
  const helperWorkflows = listWorkflowFiles().filter((wfPath) =>
    path.basename(wfPath).startsWith("_"),
  );
  assert.ok(helperWorkflows.length > 0, "expected internal helper workflows");

  const compositeActionPrefix = "$/" + ".github/actions/";
  const collectCompositeUses = (steps, seen = new Set()) =>
    listUses(steps).flatMap((ref) => {
      if (!ref.startsWith(compositeActionPrefix) || seen.has(ref)) return [ref];
      seen.add(ref);
      const actionName = ref.slice(compositeActionPrefix.length);
      const actionPath = path.join(ACTIONS_DIR, actionName, "action.yml");
      if (!fs.existsSync(actionPath)) return [ref];
      return [ref, ...collectCompositeUses(readYaml(actionPath).runs?.steps, seen)];
    });

  for (const wfPath of helperWorkflows) {
    const rel = path.relative(REPO_ROOT, wfPath);
    const doc = readYaml(wfPath);
    assert.notEqual(
      doc.permissions?.["id-token"],
      "write",
      `${rel} must not declare top-level id-token: write (innermost reusable workflow overrides OIDC job_workflow_ref; extract a composite action under .github/actions/ instead)`,
    );
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      const isBoundToCalledWorkflow = /^\$\/\.github\/workflows\/(?!_)/u.test(job?.uses ?? "");
      assert.ok(
        isBoundToCalledWorkflow || job?.permissions?.["id-token"] !== "write",
        `${rel}#${jobId} must not declare id-token: write unless it calls a public workflow of this repository (OIDC job_workflow_ref names the innermost workflow; extract a composite action under .github/actions/ instead)`,
      );
      for (const ref of collectCompositeUses(job?.steps)) {
        assert.equal(
          ref.includes("/actions/request-lane-token"),
          false,
          `${rel}#${jobId} must not invoke request-lane-token (${ref}); mint OIDC tokens in a top-level allowlisted workflow job or composite action`,
        );
      }
    }
  }
});

test("every check with a settings file also uses the settings from before the change", () => {
  const expression = (text) => `\${{ ${text} }}`;
  const checks = {
    actionlint: "run.sh",
    "editorconfig-checker": "run.sh",
    gitleaks: "scan.sh",
    psscriptanalyzer: null,
    shellcheck: "run.sh",
  };
  const lookups = fs
    .readdirSync(ACTIONS_DIR)
    .filter((name) =>
      walkFiles(path.join(ACTIONS_DIR, name)).some(
        (file) =>
          /\.(?:sh|yml)$/u.test(file) &&
          !file.endsWith(".test.sh") &&
          /\bstandards_(?:base_)?config "/u.test(fs.readFileSync(file, "utf8")),
      ),
    )
    .filter((name) => name !== "download-standards");
  assert.deepEqual(lookups.sort(), Object.keys(checks));

  for (const [name, script] of Object.entries(checks)) {
    const directory = path.join(ACTIONS_DIR, name);
    const { runs } = readYaml(path.join(directory, "action.yml"));
    const step = runs.steps.find(
      ({ run, env }) =>
        run?.includes(script ?? "standards_base_config") && env?.FIND_ONLY !== "true",
    );
    assert.equal(step.env.EVENT_NAME, expression("github.event_name"), name);
    assert.equal(
      step.env.BASE_SHA,
      expression("github.event.pull_request.base.sha || github.event.merge_group.base_sha"),
      name,
    );
    assert.equal(step.env.GH_TOKEN, expression("github.token"), name);
    if (script) {
      assert.equal(step.env.BASE_SETTINGS, "", name);
      const text = fs.readFileSync(path.join(directory, script), "utf8");
      const lookup = text.indexOf("standards_config ");
      const base = text.indexOf("standards_check_base ");
      assert.ok(base > 0 && base < lookup, `${name}: base settings run first`);
    } else {
      const analysis = runs.steps.find(
        ({ env }) => env?.SETTINGS === expression("steps.base-settings.outputs.path"),
      );
      assert.equal(analysis.if, expression("steps.base-settings.outputs.path != ''"));
    }
  }
});

test("no circular imports exist across .github/actions/ and .github/scripts/", () => {
  const files = listGithubJsTsFiles();
  const edges = new Map();
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
    const deps = new Set();
    for (const spec of extractModuleSpecifiers(fs.readFileSync(file, "utf8"))) {
      const target = resolveLocalModuleTarget(file, spec);
      if (target) {
        deps.add(path.relative(REPO_ROOT, target).replaceAll("\\", "/"));
      }
    }
    edges.set(
      rel,
      [...deps].sort((a, b) => a.localeCompare(b)),
    );
  }

  const state = new Map();
  const stack = [];
  const cycles = [];
  function visit(node) {
    state.set(node, 1);
    stack.push(node);
    for (const dep of edges.get(node) ?? []) {
      if (!edges.has(dep)) continue;
      if (state.get(dep) === 1) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep].join(" -> ");
        cycles.push(cycle);
      } else if (!state.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const node of edges.keys()) {
    if (!state.has(node)) visit(node);
  }

  assert.deepEqual(
    cycles,
    [],
    `circular imports found in .github/actions/ or .github/scripts/:\n${cycles.join("\n")}`,
  );
});

test("no production module in .github/scripts/ or .github/actions/ imports packages/automation-core/src directly", () => {
  const violations = [];
  for (const file of listGithubJsTsFiles()) {
    if (TEST_FILE_RE.test(file)) continue;
    const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
    for (const spec of extractModuleSpecifiers(fs.readFileSync(file, "utf8"))) {
      if (spec.includes("packages/automation-core/src")) {
        violations.push(`${rel} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `direct relative imports into packages/automation-core/src bypass package exports; use #automation-core/* imports:\n${violations.join("\n")}`,
  );
});

test("every local module imported by check-trusted-trigger is a protected path and in merge-paths.json", async () => {
  const { touchesProtectedPath } = await import("#automation-core/capabilities/merge-risk-policy");
  const {
    findListedPath,
    readPathRules,
  } = require("../actions/automerge-dependabot/merge-paths.cjs");
  const triggerEntries = walkFiles(path.join(ACTIONS_DIR, "check-trusted-trigger")).filter((file) =>
    MODULE_EXT_SET.has(path.extname(file)),
  );
  assert.ok(triggerEntries.length > 0, "expected JS/TS modules under check-trusted-trigger");

  const { modules: imported, unresolved } = collectTransitiveLocalModules(triggerEntries);
  assert.equal(
    resolveLocalModuleTarget(
      path.join(REPO_ROOT, "packages/automation-core/src/index.ts"),
      "#shared/runtime/github-output.ts",
    ),
    path.join(REPO_ROOT, "packages/automation-core/src/shared/runtime/github-output.ts"),
    "expected nearest package.json imports map to resolve #shared/* inside packages/automation-core",
  );
  const packageDir = makeTemporaryDirectory("imports-map-");
  fs.mkdirSync(path.join(packageDir, "lib", "a"), { recursive: true });
  fs.writeFileSync(path.join(packageDir, "lib", "a", "a.mjs"), "");
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({ imports: { "#lib/*": "./lib/*/*.mjs" } }),
  );
  assert.equal(
    resolveLocalModuleTarget(path.join(packageDir, "index.mjs"), "#lib/a"),
    path.join(packageDir, "lib", "a", "a.mjs"),
    "expected every * in an imports target to be replaced, as Node.js does",
  );
  assert.deepEqual(
    unresolved,
    [],
    `check-trusted-trigger transitive walk failed to resolve local specifier(s):\n${unresolved.join("\n")}`,
  );
  assert.ok(
    imported.includes(".github/actions/setup-api-budget/rate-guard.mjs"),
    "expected transitive closure to include setup-api-budget/rate-guard.mjs",
  );
  assert.ok(
    imported.includes(".github/actions/setup-api-budget/rate-limit-classify.mjs"),
    "expected transitive closure to include setup-api-budget/rate-limit-classify.mjs",
  );
  assert.ok(
    imported.includes(".github/actions/setup-api-budget/rate-limits.mjs"),
    "expected transitive closure to include setup-api-budget/rate-limits.mjs",
  );

  const rules = await readPathRules({
    github: {},
    repo: {},
    fullName: "melodic-software/ci-workflows",
    branch: "main",
    isPublic: true,
  });
  const unprotected = [];
  const missingMergePath = [];
  for (const relPath of imported) {
    const listed = await findListedPath({
      github: {},
      repo: {},
      mergeBase: "",
      headSha: "",
      files: [{ filename: relPath }],
      rules,
    });
    if (!listed) {
      missingMergePath.push(relPath);
    }
    if (relPath.startsWith(".github/") && !touchesProtectedPath([{ filename: relPath }])) {
      unprotected.push(relPath);
    }
  }

  assert.deepEqual(
    unprotected,
    [],
    `check-trusted-trigger imports .github/ module(s) that are not a protected path:\n${unprotected.join("\n")}`,
  );
  assert.deepEqual(
    missingMergePath,
    [],
    `check-trusted-trigger imports module(s) missing from automerge-dependabot/merge-paths.json:\n${missingMergePath.join("\n")}`,
  );
});

test("the files that decide on a review verdict exist and are protected paths", async () => {
  const { touchesProtectedPath } = await import("#automation-core/capabilities/merge-risk-policy");
  const source = "packages/automation-core/src";
  for (const file of [
    `${source}/capabilities/merge-risk-classifier/classifier-verdict.ts`,
    `${source}/capabilities/merge-risk-classifier/merge-risk-classifier.md`,
    `${source}/capabilities/merge-risk-policy/owner-release.ts`,
    `${source}/capabilities/pull-request-review/codex-comment-parser.ts`,
    `${source}/capabilities/pull-request-review/codex-fallback.ts`,
    `${source}/capabilities/pull-request-review/degradation.ts`,
    `${source}/capabilities/pull-request-review/owner-release-match.ts`,
    `${source}/capabilities/pull-request-review/partition-verdict.ts`,
    `${source}/capabilities/pull-request-review/review-stage-verdicts.ts`,
    `${source}/capabilities/pull-request-review/review-wait.ts`,
    `${source}/capabilities/pull-request-review/semantic-classifier-routing.ts`,
    `${source}/capabilities/pull-request-review/verdict-reducer.ts`,
    `${source}/shared/agent-execution/failure-classifier.ts`,
    `${source}/shared/agent-execution/harnesses/claude-code/stream-claude.ts`,
    `${source}/shared/agent-execution/middleware/canonical-outcome-writer.ts`,
    `${source}/shared/kernel/hard-billing-paths.ts`,
    `${source}/shared/kernel/limit-refusal.ts`,
    `${source}/shared/kernel/routine-paths.ts`,
    "vendor/yaml.min.cjs",
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), file);
    assert.ok(touchesProtectedPath([{ filename: file }]), file);
  }
});

test("the central merge job leaves the script modules that decide on review reuse to a session", async () => {
  const {
    findListedPath,
    readPathRules,
  } = require("../actions/automerge-dependabot/merge-paths.cjs");
  const rules = await readPathRules({
    github: {},
    repo: {},
    fullName: "melodic-software/ci-workflows",
    branch: "main",
    isPublic: true,
  });
  const { modules } = collectTransitiveLocalModules(
    [
      "automation-pr-review-state.mjs",
      "automation-pr-review-ops.mjs",
      "automation-pr-review-assignment.mjs",
    ].map((name) => path.join(SCRIPTS_DIR, name)),
  );
  const scripts = modules.filter(
    (file) => path.posix.dirname(file) === ".github/scripts" || file.startsWith(".github/actions/"),
  );
  assert.ok(scripts.includes(".github/scripts/review-contract-shell-paths.mjs"));
  assert.ok(scripts.includes(".github/actions/label-outside-actor/flag.mjs"));
  const unlisted = new Set();
  for (const filename of scripts) {
    const args = { github: {}, repo: {}, mergeBase: "", headSha: "", files: [{ filename }], rules };
    if (!(await findListedPath(args))) unlisted.add(filename);
  }
  const usedFarBeyondReviews = [
    ".github/scripts/git-auth-env.mjs",
    ".github/scripts/load-standards-module.cjs",
    ".github/scripts/pr-git.mjs",
    ".github/scripts/workflow-commands.cjs",
    ".github/scripts/workflow-yaml.cjs",
  ];
  assert.deepEqual(unlisted, new Set(usedFarBeyondReviews));
});

const RUN_CLAUDE_CLI_DIR = path.join(ACTIONS_DIR, "run-claude-cli");
const RUN_CLAUDE_CLI_USES_RE = /(?:^|\/)run-claude-cli(?:@|\/|$)/u;
const RUN_CLAUDE_CLI_PATH_RE = /run-claude-cli[\\/]/u;
const RUN_CLAUDE_CLI_JOIN_RE =
  /(?:path\.(?:join|resolve)|spawn(?:Sync)?|execFile(?:Sync)?)\s*\([^)]*["']run-claude-cli["']/u;
const SHELL_SCRIPT_EXT_RE = /\.(?:sh|bash|py|ps1)$/u;

function isInsideDir(file, dir) {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function hasActiveShellRunClaudeCliRef(text) {
  return text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*#/u.test(line))
    .some((line) => RUN_CLAUDE_CLI_PATH_RE.test(line));
}

function checkJsTsRunClaudeCliRef(file, rel, text, violations) {
  for (const spec of extractModuleSpecifiers(text)) {
    const target = resolveLocalModuleTarget(file, spec);
    if (target && isInsideDir(target, RUN_CLAUDE_CLI_DIR)) {
      violations.push(`${rel} imports ${spec}`);
    }
  }
  const stripped = stripJsComments(text);
  if (RUN_CLAUDE_CLI_PATH_RE.test(stripped) || RUN_CLAUDE_CLI_JOIN_RE.test(stripped)) {
    violations.push(`${rel} references path under run-claude-cli`);
  }
}

function checkActionYamlRunClaudeCliRef(file, rel, violations) {
  const doc = readYaml(file);
  for (const step of flattenSteps(doc.runs?.steps)) {
    if (step?.uses && RUN_CLAUDE_CLI_USES_RE.test(String(step.uses))) {
      violations.push(`${rel} uses ${step.uses}`);
    }
    if (step?.run && hasActiveShellRunClaudeCliRef(String(step.run))) {
      violations.push(`${rel} executes path under run-claude-cli`);
    }
  }
}

function checkWorkflowYamlRunClaudeCliRef(file, rel, violations) {
  const doc = readYaml(file);
  for (const job of Object.values(doc.jobs ?? {})) {
    if (job?.uses && RUN_CLAUDE_CLI_USES_RE.test(String(job.uses))) {
      violations.push(`${rel} uses ${job.uses}`);
    }
    for (const step of flattenSteps(job?.steps)) {
      if (step?.uses && RUN_CLAUDE_CLI_USES_RE.test(String(step.uses))) {
        violations.push(`${rel} uses ${step.uses}`);
      }
      if (step?.run && hasActiveShellRunClaudeCliRef(String(step.run))) {
        violations.push(`${rel} executes path under run-claude-cli`);
      }
    }
  }
}

function checkFileRunClaudeCliRef(file, rel, violations) {
  if (path.basename(file) === "action.yml") {
    checkActionYamlRunClaudeCliRef(file, rel, violations);
    return;
  }
  const text = fs.readFileSync(file, "utf8");
  if (MODULE_EXT_SET.has(path.extname(file))) {
    checkJsTsRunClaudeCliRef(file, rel, text, violations);
    return;
  }
  if (SHELL_SCRIPT_EXT_RE.test(file) && hasActiveShellRunClaudeCliRef(text)) {
    violations.push(`${rel} references path under run-claude-cli`);
  }
}

test("retired run-claude-cli action stays removed and unreferenced across workflows, actions, and scripts", () => {
  assert.equal(
    fs.existsSync(RUN_CLAUDE_CLI_DIR),
    false,
    "retired .github/actions/run-claude-cli/ must not be reintroduced",
  );

  const skipDirs = new Set(["node_modules", ".git", "fixtures"]);
  const violations = [];
  for (const file of listWorkflowFiles()) {
    const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
    checkWorkflowYamlRunClaudeCliRef(file, rel, violations);
  }
  const candidates = [
    ...walkFiles(ACTIONS_DIR, { skipDirs }),
    ...walkFiles(SCRIPTS_DIR, { skipDirs }).filter((file) => !TEST_FILE_RE.test(file)),
  ];

  for (const file of candidates) {
    const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
    checkFileRunClaudeCliRef(file, rel, violations);
  }

  assert.deepEqual(
    violations,
    [],
    `legacy .github/actions/run-claude-cli/ has been retired; use run-automation-core instead:\n${violations.join("\n")}`,
  );
});
