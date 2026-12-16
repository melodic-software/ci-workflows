"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

const FULL_SHA_REF = /@[0-9a-f]{40}$/u;
const FIRST_PARTY_REUSABLE_MAIN =
  /^melodic-software\/ci-workflows\/\.github\/workflows\/[^@]+@main$/u;
const ADVISORY_LANE_PATTERN =
  /(?:^|[-/])(?:review-pull-request|claude|review)(?:[-/]|$)/iu;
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
  return out.sort();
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

function isPinnedUses(ref) {
  return (
    ref.startsWith("./") ||
    ref.startsWith("$/") ||
    FULL_SHA_REF.test(ref) ||
    FIRST_PARTY_REUSABLE_MAIN.test(ref)
  );
}

test("Claude and automation review lanes stay advisory and never gate CI Status", () => {
  const ciStatusJobs = [];
  for (const wfPath of listWorkflowFiles()) {
    const rel = path.relative(REPO_ROOT, wfPath);
    const doc = parseWorkflow(fs.readFileSync(wfPath, "utf8"));
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (jobId === "ci-status" || job.name === "CI Status") {
        ciStatusJobs.push(`${rel}#${jobId}`);
        const needs = Array.isArray(job.needs)
          ? job.needs
          : job.needs
            ? [job.needs]
            : [];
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
  assert.ok(
    actions.length > 0,
    "expected composite actions under .github/actions",
  );
  for (const actionPath of actions) {
    const rel = path.relative(REPO_ROOT, actionPath);
    const doc = parseWorkflow(fs.readFileSync(actionPath, "utf8"));
    for (const [inputName, inputDef] of Object.entries(doc.inputs ?? {})) {
      assert.equal(
        typeof inputDef?.description === "string" &&
          inputDef.description.trim().length > 0,
        true,
        `${rel}: input "${inputName}" must carry a non-empty description`,
      );
    }
  }
});

test("guard actions are the sole implementation of their guards", () => {
  const roots = [
    path.join(REPO_ROOT, ".github"),
    path.join(REPO_ROOT, "packages"),
    path.join(REPO_ROOT, ".lefthook"),
  ];
  for (const root of roots) {
    for (const file of walkFiles(root)) {
      const base = path.basename(file);
      const expectedDir = CANONICAL_GUARD_DIRS.get(base);
      if (!expectedDir) continue;
      const relDir = path
        .relative(REPO_ROOT, path.dirname(file))
        .replaceAll("\\", "/");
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

test("run-checks.yml consolidates checks into a single job of composite steps", () => {
  const checksDoc = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS_DIR, "run-checks.yml"), "utf8"),
  );
  const jobIds = Object.keys(checksDoc.jobs ?? {});
  assert.deepEqual(
    jobIds,
    ["run-checks"],
    "run-checks.yml must consolidate all checks into one run-checks job",
  );
});

test("run-checks.yml downloads standards before every check that reads it", () => {
  const { steps } = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS_DIR, "run-checks.yml"), "utf8"),
  ).jobs["run-checks"];
  const downloadAt = steps.findIndex(
    (s) => s.uses === "$/.github/actions/download-standards",
  );
  assert.notEqual(downloadAt, -1);
  const actionTexts = (step) =>
    String(step.uses ?? "").startsWith("$/")
      ? walkFiles(path.join(REPO_ROOT, step.uses.replace("$/", "")))
          .filter((file) => /(?:action\.yml|\.sh)$/u.test(file))
          .map((file) => fs.readFileSync(file, "utf8"))
      : [];
  const downloadsItself = (step) =>
    actionTexts(step).some((text) =>
      /^\s*uses: \$\/\.github\/actions\/download-standards\s*$/mu.test(text),
    );
  const readsStandards = (step) =>
    downloadsItself(step) ||
    actionTexts(step).some((text) => text.includes("/download-standards/"));
  const flat = (list) => list.flatMap((s) => (s.parallel ? s.parallel : [s]));
  assert.deepEqual(flat(steps.slice(0, downloadAt)).filter(readsStandards), []);
  const readers = flat(steps.slice(downloadAt + 1)).filter(readsStandards);
  assert.deepEqual(
    readers.filter(downloadsItself).map((step) => step.id),
    ["max_file_lines", "static_analysis"],
    "checks that start their own download are found",
  );
  const gate = steps.find((s) => s.id === "standards");
  assert.ok(gate, "the standards gate step exists");
  assert.match(
    steps[downloadAt].if,
    /^\$\{\{ steps\.standards\.outputs\.needed == 'true' \}\}$/u,
  );
  assert.ok(steps.indexOf(gate) < downloadAt);
  const needPreWarm = readers.filter((step) => !downloadsItself(step));
  assert.ok(
    needPreWarm.length >= 7,
    "the checks that read standards are found",
  );
  for (const { name, if: condition } of needPreWarm) {
    const match = /\binputs\.([a-z-]+) &&/u.exec(condition ?? "");
    assert.ok(match, `${name} names no input in its condition`);
    const [, input] = match;
    assert.match(
      gate.env.CHECKS,
      new RegExp(`\\binputs\\.${input}(?![\\w-])`, "u"),
      name,
    );
  }
});

test("run-checks.yml pre-warms standards exactly when a check that reads it is on", () => {
  const { steps } = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS_DIR, "run-checks.yml"), "utf8"),
  ).jobs["run-checks"];
  const gate = steps.find((s) => s.id === "standards");
  assert.ok(gate, "the standards gate step exists");
  assert.equal(gate.shell, "bash");
  const inputs = [
    ...gate.env.CHECKS.matchAll(/\$\{\{ inputs\.([a-z-]+) \}\}/gu),
  ].map(([, name]) => name);
  assert.ok(inputs.length >= 7, gate.env.CHECKS);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "standards-gate-"));
  const needed = (on) => {
    const output = path.join(dir, "output");
    fs.writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", gate.run], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        CHECKS: gate.env.CHECKS.replace(
          /\$\{\{ inputs\.([a-z-]+) \}\}/gu,
          (_, name) => String(on.has(name)),
        ),
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(output, "utf8");
  };
  try {
    assert.equal(needed(new Set()), "needed=false\n");
    for (const name of inputs) {
      assert.equal(needed(new Set([name])), "needed=true\n", name);
    }
    assert.equal(needed(new Set(inputs)), "needed=true\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every external uses: ref in workflows and composite actions is SHA-pinned", () => {
  const workflowFiles = listWorkflowFiles();
  const actionFiles = listActionFiles();
  assert.ok(workflowFiles.length > 0, "expected at least one workflow file");
  assert.ok(actionFiles.length > 0, "expected at least one action file");
  for (const wfPath of workflowFiles) {
    const rel = path.relative(REPO_ROOT, wfPath);
    const doc = parseWorkflow(fs.readFileSync(wfPath, "utf8"));
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (job.uses) {
        const ref = String(job.uses);
        assert.equal(
          isPinnedUses(ref),
          true,
          `${rel}#${jobId} uses unpinned ref "${ref}"`,
        );
      }
      const steps = (job.steps ?? []).flatMap((s) => s?.parallel ?? [s]);
      for (const step of steps) {
        if (!step?.uses) continue;
        const ref = String(step.uses);
        assert.equal(
          isPinnedUses(ref),
          true,
          `${rel}#${jobId} step uses unpinned ref "${ref}"`,
        );
      }
    }
  }

  for (const actionPath of listActionFiles()) {
    const rel = path.relative(REPO_ROOT, actionPath);
    const doc = parseWorkflow(fs.readFileSync(actionPath, "utf8"));
    const steps = (doc.runs?.steps ?? []).flatMap((s) => s?.parallel ?? [s]);
    for (const step of steps) {
      if (!step?.uses) continue;
      const ref = String(step.uses);
      assert.equal(
        isPinnedUses(ref),
        true,
        `${rel} step uses unpinned ref "${ref}"`,
      );
    }
  }
});

test("every composite action run: step declares an explicit shell", () => {
  const actionFiles = listActionFiles();
  assert.ok(actionFiles.length > 0, "expected at least one action file");
  for (const actionPath of actionFiles) {
    const rel = path.relative(REPO_ROOT, actionPath);
    const doc = parseWorkflow(fs.readFileSync(actionPath, "utf8"));
    const steps = (doc.runs?.steps ?? []).flatMap((s) => s?.parallel ?? [s]);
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

test("root agent instructions stay minimal and shadow docs/reference/ stays absent", () => {
  const agentsBytes = fs.statSync(path.join(REPO_ROOT, "AGENTS.md")).size;
  assert.ok(
    agentsBytes <= 512,
    `AGENTS.md is ${agentsBytes} bytes; keep root instructions <= 512 bytes and encode rules as tests`,
  );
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
  for (const dir of [
    path.join(REPO_ROOT, ".github"),
    path.join(REPO_ROOT, "packages"),
  ]) {
    for (const file of walkFiles(dir, { skipDirs })) {
      const text = fs.readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/u);
      for (let i = 0; i < lines.length; i += 1) {
        if (deepParentRe.test(lines[i])) {
          violations.push(
            `${path.relative(REPO_ROOT, file)}:${i + 1}: ${lines[i].trim()}`,
          );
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

test("run-checks.yml wires all 11 static-analysis tools with automation.json absorption under 500 lines", () => {
  const raw = fs.readFileSync(
    path.join(WORKFLOWS_DIR, "run-checks.yml"),
    "utf8",
  );
  assert.ok(
    raw.split(/\r?\n/u).length <= 500,
    "run-checks.yml must stay within maxWorkflowLines (500)",
  );
  const doc = parseWorkflow(raw);
  const steps = doc.jobs["run-checks"].steps;
  const sa = steps.find((step) => step.id === "static_analysis");
  assert.ok(sa, "static_analysis step must exist");
  assert.equal(
    sa.with.tools,
    "osv-scanner,biome,ruff,golangci,knip,vulture,ast-grep,ty,hadolint,yamllint,tombi",
  );
  assert.equal(sa.env.CONFIG_PATH, `\${{ inputs.config-path }}`);
  assert.equal(
    sa.env.DETECT_RESULTS,
    `\${{ steps.detect.outputs.results || '{}' }}`,
  );
  const stage = steps.find((step) => step.id === "stage-outcome");
  for (const key of ["TY", "HADOLINT", "YAMLLINT", "TOMBI"]) {
    assert.ok(stage.env[key], `stage-outcome env must forward ${key}`);
  }
});
