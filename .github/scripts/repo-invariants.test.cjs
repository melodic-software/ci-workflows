"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { readAssignments } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

const FULL_SHA_REF = /@[0-9a-f]{40}$/u;
const FIRST_PARTY_REUSABLE_MAIN =
  /^melodic-software\/ci-workflows\/\.github\/workflows\/[^@]+@main$/u;
const ADVISORY_LANE_PATTERN = /(?:^|[-/])(?:review-pull-request|claude|review)(?:[-/]|$)/iu;
const CANONICAL_GUARD_DIRS = new Map([
  ["check-heading-cites.sh", ".github/actions/check-markdown-references"],
  ["check-exec-bit.sh", ".github/actions/check-exec-bit"],
  ["check-machine-specific-paths.sh", ".github/actions/check-machine-paths"],
  ["scan-tree.sh", ".github/actions/check-comment-markers"],
]);

function walkFiles(dir, { skipDirs = new Set(["node_modules", ".git"]) } = {}) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      out.push(...walkFiles(full, { skipDirs }));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function listWorkflowFiles() {
  return fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .map((f) => path.join(WORKFLOWS_DIR, f));
}

function listActionFiles() {
  return walkFiles(ACTIONS_DIR, {
    skipDirs: new Set(["node_modules", ".git", "fixtures"]),
  }).filter((f) => path.basename(f) === "action.yml");
}

function readYaml(file) {
  return parseWorkflow(fs.readFileSync(file, "utf8"));
}

function flattenSteps(steps) {
  return (steps ?? []).flatMap((s) => s?.parallel ?? [s]);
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
  return (
    ref.startsWith("./") ||
    ref.startsWith("$/") ||
    FULL_SHA_REF.test(ref) ||
    FIRST_PARTY_REUSABLE_MAIN.test(ref)
  );
}

// https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/troubleshooting-rules#concurrency
test("workflows that an organization ruleset can require never cancel a run in progress", () => {
  for (const name of ["pr-check-contract.yml", "pr-verify-branch-origin.yml"]) {
    const { concurrency } = readYaml(path.join(WORKFLOWS_DIR, name));
    assert.equal(concurrency["cancel-in-progress"], false, name);
  }
});

test("Claude and automation review lanes stay advisory and never gate CI Status", () => {
  const ciStatusJobs = [];
  for (const wfPath of listWorkflowFiles()) {
    const rel = path.relative(REPO_ROOT, wfPath);
    const doc = readYaml(wfPath);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (jobId === "ci-status" || job.name === "CI Status") {
        ciStatusJobs.push(`${rel}#${jobId}`);
        const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
        for (const dep of needs) {
          assert.doesNotMatch(
            String(dep),
            ADVISORY_LANE_PATTERN,
            `${rel}#${jobId} must not gate on advisory lane "${dep}"`,
          );
        }
      }
    }
  }
  assert.deepEqual(
    ciStatusJobs,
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
    ["run-checks", "run-repo-code-checks", "run-checks-single"],
    "run-checks.yml keeps cache-writing core checks separate from repo-code jobs and routes single mode to cache-mode: read",
  );
});

const STANDARDS_GATES = {
  "run-checks": "needs-standards",
  "run-repo-code-checks": "repo-code-needs-standards",
  "run-checks-single": "needs-standards",
};

const REPO_CODE_STANDARDS_READERS = new Set([
  "markdown",
  "lychee-offline",
  "biome",
  "ruff",
  "golangci",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "psscriptanalyzer",
]);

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
  const { STANDARDS_READING_CHECKS } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "resolve-run-checks-options", "resolve.ts")).href
  );
  const ownDownloads = {};
  let preWarmed = 0;
  for (const [job, gateOutput] of Object.entries(STANDARDS_GATES)) {
    const found = standardsReaders(checkJobs[job].steps, gateOutput);
    ownDownloads[job] = found.ownDownload;
    preWarmed += found.needPreWarm.length;
    for (const { name, if: condition } of found.needPreWarm) {
      const match = /\bsteps\.opts\.outputs\.([a-z-]+) == 'true' &&/u.exec(condition ?? "");
      assert.ok(match, `${name} names no resolved option in its condition`);
      const [, optionName] = match;
      assert.ok(
        STANDARDS_READING_CHECKS.includes(optionName),
        `${name} (${optionName}) must be tracked by STANDARDS_READING_CHECKS`,
      );
      if (job !== "run-checks-single") {
        assert.equal(
          REPO_CODE_STANDARDS_READERS.has(optionName),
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
        "max_file_lines",
        "policy_ratchets",
        "osv_scanner",
        "workflow_policies",
        "policy_literals",
      ],
      "run-repo-code-checks": ["psscriptanalyzer", "static_analysis"],
      "run-checks-single": [
        "comment_lint",
        "max_file_lines",
        "policy_ratchets",
        "osv_scanner",
        "workflow_policies",
        "policy_literals",
        "psscriptanalyzer",
        "static_analysis",
      ],
    },
    "checks that start their own download are found",
  );
  assert.ok(preWarmed >= 7, "the checks that read standards are found");
});

function standardsReaders(steps, gateOutput) {
  const downloadAt = steps.findIndex((s) => s.uses === "$/.github/actions/download-standards");
  assert.notEqual(downloadAt, -1);
  const downloadsItself = (step) =>
    actionTexts(step).some((text) =>
      /^\s*uses: \$\/\.github\/actions\/download-standards\s*$/mu.test(text),
    );
  const readsStandards = (step) =>
    downloadsItself(step) ||
    actionTexts(step).some((text) => text.includes("/download-standards/"));
  assert.deepEqual(flattenSteps(steps.slice(0, downloadAt)).filter(readsStandards), []);
  const readers = flattenSteps(steps.slice(downloadAt + 1)).filter(readsStandards);
  const gate = steps.find((s) => s.id === "opts");
  assert.ok(gate, "the resolve-run-checks-options step exists");
  assert.equal(gate.uses, "$/.github/actions/resolve-run-checks-options");
  assert.equal(steps[downloadAt].if, `\${{ steps.opts.outputs.${gateOutput} == 'true' }}`);
  assert.ok(steps.indexOf(gate) < downloadAt);
  return {
    ownDownload: readers.filter(downloadsItself).map((step) => step.id),
    needPreWarm: readers.filter((step) => !downloadsItself(step)),
  };
}

test("run-checks.yml pre-warms standards in each job exactly when a check of that job that reads it is on", async () => {
  const { resolveRunChecksOptions, STANDARDS_READING_CHECKS } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "resolve-run-checks-options", "resolve.ts")).href
  );
  assert.ok(STANDARDS_READING_CHECKS.length >= 7);
  const dir = makeTemporaryDirectory("standards-gate-");
  const allOff = Object.fromEntries(STANDARDS_READING_CHECKS.map((name) => [name, false]));
  const needed = (on) => {
    const opts = { ...allOff };
    for (const name of on) opts[name] = true;
    const out = resolveRunChecksOptions({
      rootDir: dir,
      optionsJson: JSON.stringify(opts),
    });
    return {
      "run-checks": out["needs-standards"],
      "run-repo-code-checks": out["repo-code-needs-standards"],
    };
  };
  assert.deepEqual(needed([]), {
    "run-checks": "false",
    "run-repo-code-checks": "false",
  });
  for (const name of STANDARDS_READING_CHECKS) {
    const inRepoCodeJob = REPO_CODE_STANDARDS_READERS.has(name);
    assert.deepEqual(
      needed([name]),
      {
        "run-checks": String(!inRepoCodeJob),
        "run-repo-code-checks": String(inRepoCodeJob),
      },
      name,
    );
  }
  assert.deepEqual(needed(STANDARDS_READING_CHECKS), {
    "run-checks": "true",
    "run-repo-code-checks": "true",
  });
  for (const name of STANDARDS_READING_CHECKS) {
    const out = resolveRunChecksOptions({
      rootDir: dir,
      optionsJson: JSON.stringify({ ...allOff, [name]: true }),
      executionMode: "single",
    });
    assert.equal(out["needs-standards"], "true", `${name} in single mode`);
  }
  assert.throws(
    () => resolveRunChecksOptions({ rootDir: dir, executionMode: "invalid" }),
    /execution-mode must be single or split/u,
  );
});

test("every external uses: ref in workflows and composite actions is SHA-pinned", () => {
  const workflowFiles = listWorkflowFiles();
  const actionFiles = listActionFiles();
  assert.ok(workflowFiles.length > 0, "expected at least one workflow file");
  assert.ok(actionFiles.length > 0, "expected at least one action file");
  for (const wfPath of workflowFiles) {
    const rel = path.relative(REPO_ROOT, wfPath);
    const doc = readYaml(wfPath);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (job.uses) {
        const ref = String(job.uses);
        assert.equal(isPinnedUses(ref), true, `${rel}#${jobId} uses unpinned ref "${ref}"`);
      }
      const steps = flattenSteps(job.steps);
      for (const step of steps) {
        if (!step?.uses) continue;
        const ref = String(step.uses);
        assert.equal(isPinnedUses(ref), true, `${rel}#${jobId} step uses unpinned ref "${ref}"`);
      }
    }
  }

  for (const actionPath of actionFiles) {
    const rel = path.relative(REPO_ROOT, actionPath);
    const doc = readYaml(actionPath);
    const steps = flattenSteps(doc.runs?.steps);
    for (const step of steps) {
      if (!step?.uses) continue;
      const ref = String(step.uses);
      assert.equal(isPinnedUses(ref), true, `${rel} step uses unpinned ref "${ref}"`);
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

test("run-checks.yml wires all 10 static-analysis tools with automation.json absorption", () => {
  const doc = readYaml(path.join(WORKFLOWS_DIR, "run-checks.yml"));
  const repoCodeDoc = readYaml(path.join(WORKFLOWS_DIR, "_run-repo-code-checks.yml"));
  const singleDoc = readYaml(path.join(WORKFLOWS_DIR, "_run-checks-single.yml"));
  assert.equal(doc.on.workflow_call.inputs["options-json"]?.type, "string");
  assert.equal(doc.on.workflow_call.inputs["options-json"]?.default, "{}");
  const repoCodeTools = [
    "biome",
    "ruff",
    "golangci",
    "knip",
    "ast-grep",
    "ty",
    "hadolint",
    "yamllint",
    "tombi",
  ];
  for (const [workflowDoc, job, id, output, tools, stageId] of [
    [
      doc,
      "run-checks",
      "osv_scanner",
      "osv-scanner-options-json",
      ["osv-scanner"],
      "stage-outcome",
    ],
    [
      repoCodeDoc,
      "run-repo-code-checks",
      "static_analysis",
      "repo-code-static-analysis-options-json",
      repoCodeTools,
      "stage-outcome",
    ],
    [
      singleDoc,
      "run-checks-single",
      "osv_scanner",
      "osv-scanner-options-json",
      ["osv-scanner"],
      "stage-core-outcome",
    ],
    [
      singleDoc,
      "run-checks-single",
      "static_analysis",
      "repo-code-static-analysis-options-json",
      repoCodeTools,
      "stage-outcome",
    ],
  ]) {
    const steps = workflowDoc.jobs[job].steps;
    const opts = steps.find((step) => step.id === "opts");
    assert.ok(opts, `${job}: opts step must exist`);
    assert.equal(opts.uses, "$/.github/actions/resolve-run-checks-options");
    const sa = steps.find((step) => step.id === id);
    assert.ok(sa, `${job}: ${id} step must exist`);
    assert.equal(sa.uses, "$/.github/actions/check-static-analysis");
    assert.equal(sa.with["options-json"], `\${{ steps.opts.outputs.${output} }}`);
    assert.equal(sa.env.CONFIG_PATH, `\${{ steps.opts.outputs.config-path }}`);
    assert.equal(sa.env.DETECT_RESULTS, `\${{ steps.detect.outputs.results || '{}' }}`);
    const stage = steps.find((step) => step.id === stageId);
    const staged = readAssignments(stage.with["computed-outcomes"]);
    for (const tool of tools) {
      assert.equal(
        staged[tool],
        `\${{ steps.${id}.outputs.${tool}-outcome || steps.${id}.outcome }}`,
        `${job}:${stageId}: must forward ${tool}`,
      );
    }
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

  const collectCompositeUses = (steps, seen = new Set()) => {
    const found = [];
    for (const step of flattenSteps(steps)) {
      const ref = String(step?.uses ?? "");
      if (!ref) continue;
      found.push(ref);
      if (ref.startsWith("$/" + ".github/actions/")) {
        const actionName = ref.slice(("$/" + ".github/actions/").length);
        if (seen.has(actionName)) continue;
        seen.add(actionName);
        const actionPath = path.join(ACTIONS_DIR, actionName, "action.yml");
        if (fs.existsSync(actionPath)) {
          const actionDoc = readYaml(actionPath);
          found.push(...collectCompositeUses(actionDoc.runs?.steps, seen));
        }
      }
    }
    return found;
  };

  for (const wfPath of helperWorkflows) {
    const rel = path.relative(REPO_ROOT, wfPath);
    const doc = readYaml(wfPath);
    assert.notEqual(
      doc.permissions?.["id-token"],
      "write",
      `${rel} must not declare top-level id-token: write (innermost reusable workflow overrides OIDC job_workflow_ref; extract a composite action under .github/actions/ instead)`,
    );
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      assert.notEqual(
        job?.permissions?.["id-token"],
        "write",
        `${rel}#${jobId} must not declare id-token: write (extract a composite action under .github/actions/ so OIDC job_workflow_ref stays bound to the allowlisted caller workflow)`,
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

const SCRIPTS_DIR = path.join(REPO_ROOT, ".github", "scripts");
const MODULE_EXTENSIONS = [".mjs", ".cjs", ".js", ".ts", ".mts"];
const MODULE_EXT_SET = new Set(MODULE_EXTENSIONS);
const COMMENTS_OR_STRINGS_RE =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;
const MODULE_SPECIFIER_RE =
  /(?:(?:import|export)\s+(?:[^"'`;]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/gu;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:c|m)?[jt]s$/u;

function stripJsComments(source) {
  return source.replace(COMMENTS_OR_STRINGS_RE, (match) =>
    match.startsWith("//") || match.startsWith("/*") ? " " : match,
  );
}

function extractModuleSpecifiers(source) {
  const specifiers = [];
  for (const match of stripJsComments(source).matchAll(MODULE_SPECIFIER_RE)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function listGithubJsTsFiles() {
  const skipDirs = new Set(["node_modules", ".git", "fixtures"]);
  return [ACTIONS_DIR, SCRIPTS_DIR]
    .flatMap((dir) => walkFiles(dir, { skipDirs }))
    .filter((file) => MODULE_EXT_SET.has(path.extname(file)));
}

function resolveFileCandidate(candidate) {
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }
  for (const ext of MODULE_EXTENSIONS) {
    const withExt = `${candidate}${ext}`;
    if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) {
      return withExt;
    }
  }
  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    for (const ext of MODULE_EXTENSIONS) {
      const idx = path.join(candidate, `index${ext}`);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return idx;
      }
    }
  }
  return null;
}

const packageImportsCache = new Map();

function readPackageImports(pkgDir) {
  if (!packageImportsCache.has(pkgDir)) {
    const pkgPath = path.join(pkgDir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const entries = Object.entries(pkg.imports ?? {}).sort(
      ([a], [b]) => Number(a.includes("*")) - Number(b.includes("*")) || b.length - a.length,
    );
    packageImportsCache.set(pkgDir, entries);
  }
  return packageImportsCache.get(pkgDir);
}

function findNearestPackageDir(fromFile) {
  let dir = path.dirname(fromFile);
  while (true) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    if (dir === REPO_ROOT) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function unwrapImportTarget(value) {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return null;
  for (const key of ["node", "import", "require", "default"]) {
    if (key in value) {
      const resolved = unwrapImportTarget(value[key]);
      if (resolved) return resolved;
    }
  }
  return null;
}

function matchImportPattern(specifier, pattern, rawTarget, pkgDir) {
  const target = unwrapImportTarget(rawTarget);
  if (!target) return null;
  if (!pattern.includes("*")) {
    return specifier === pattern ? path.resolve(pkgDir, target) : null;
  }
  const [prefix, suffix] = pattern.split("*");
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return null;
  const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
  return path.resolve(pkgDir, target.replace("*", wildcard));
}

function resolveImportMapTarget(fromFile, specifier) {
  const pkgDir = findNearestPackageDir(fromFile);
  if (!pkgDir) return null;
  for (const [pattern, rawTarget] of readPackageImports(pkgDir)) {
    const matched = matchImportPattern(specifier, pattern, rawTarget, pkgDir);
    if (matched) return matched;
  }
  return null;
}

function resolveLocalModuleTarget(fromFile, specifier) {
  if (specifier.startsWith(".")) {
    return resolveFileCandidate(path.resolve(path.dirname(fromFile), specifier));
  }
  if (specifier.startsWith("#")) {
    const mapped = resolveImportMapTarget(fromFile, specifier);
    return mapped ? resolveFileCandidate(mapped) : null;
  }
  return null;
}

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

function collectTransitiveLocalModules(entryFiles) {
  const visited = new Set(entryFiles);
  const queue = [...entryFiles];
  const unresolved = [];
  while (queue.length > 0) {
    const current = queue.shift();
    const relCurrent = path.relative(REPO_ROOT, current).replaceAll("\\", "/");
    for (const spec of extractModuleSpecifiers(fs.readFileSync(current, "utf8"))) {
      if (!spec.startsWith(".") && !spec.startsWith("#")) continue;
      const target = resolveLocalModuleTarget(current, spec);
      if (!target) {
        unresolved.push(`${relCurrent} -> ${spec}`);
        continue;
      }
      if (!visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }
  return {
    modules: [...visited]
      .map((file) => path.relative(REPO_ROOT, file).replaceAll("\\", "/"))
      .sort((a, b) => a.localeCompare(b)),
    unresolved: [...new Set(unresolved)].sort((a, b) => a.localeCompare(b)),
  };
}

test("every local module imported by check-trusted-trigger is covered by DEFAULT_CRITICAL_LIVE_PROD_PATHS and merge-paths.json", async () => {
  const { evaluateBlastRadius } = await import("#automation-core/capabilities/merge-risk-policy");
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
  const missingCritical = [];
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
    if (relPath.startsWith(".github/")) {
      const blast = evaluateBlastRadius({ files: [{ filename: relPath }] });
      if (blast.radius !== "irreversible-live-prod") {
        missingCritical.push(`${relPath} (radius=${blast.radius})`);
      }
    }
  }

  assert.deepEqual(
    missingCritical,
    [],
    `check-trusted-trigger imports .github/ module(s) missing from DEFAULT_CRITICAL_LIVE_PROD_PATHS:\n${missingCritical.join("\n")}`,
  );
  assert.deepEqual(
    missingMergePath,
    [],
    `check-trusted-trigger imports module(s) missing from automerge-dependabot/merge-paths.json:\n${missingMergePath.join("\n")}`,
  );
});
