"use strict";

// GitHub Actions enforces a 500 KB maximum per workflow file under
// .github/workflows/ (https://docs.github.com/en/actions/reference/limits).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const MAX_WORKFLOW_BYTES = 400_000;
const MAX_SCRIPT_LINES = 400;
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const SCRIPT_ROOTS = [
  path.join(REPO_ROOT, ".github", "actions"),
  path.join(REPO_ROOT, ".github", "scripts"),
];
const SCRIPT_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".sh"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "fixtures", "standards-engines"]);
const TEST_OR_HARNESS_RE =
  /(?:\.(?:test|spec)\.[a-z0-9]+|(?:^|-)test-helpers\.sh|-(?:harness|fixtures)\.[cm]?[jt]s)$/iu;

const LEGACY_SCRIPT_LINE_LIMITS = Object.freeze({
  ".github/actions/_review-verdict/verdict-schema.mjs": 456,
  ".github/actions/_review-verdict/verify-verdict.mjs": 905,
  ".github/actions/automerge-dependabot/fleet.cjs": 571,
  ".github/actions/automerge-dependabot/gate.cjs": 883,
  ".github/actions/automerge-dependabot/queue.cjs": 423,
  ".github/actions/check-graphql-operations/check.cjs": 679,
  ".github/actions/check-static-analysis/run.mjs": 545,
  ".github/actions/check-static-analysis/tools/knip.mjs": 613,
  ".github/actions/check-static-analysis/tools/package-deps.mjs": 413,
  ".github/actions/check-static-analysis/tools/ruff.mjs": 405,
  ".github/actions/check-trusted-trigger/check-trusted-trigger.mjs": 467,
  ".github/actions/collect-review-standards/collect.mjs": 410,
  ".github/actions/collect-unblock-context/collect.cjs": 756,
  ".github/actions/delete-stale-branches/cleanup.mjs": 447,
  ".github/actions/pr-require-checks/check-queue-holds/check.mjs": 463,
  ".github/actions/publish-stage-telemetry/stage-payload.mjs": 422,
  ".github/actions/publish-sync-pr/publish-pr.cjs": 674,
  ".github/actions/publish-work-result/publish.mjs": 408,
  ".github/actions/reconcile-ci-budget-failover/policy.ts": 600,
  ".github/actions/reconcile-ci-budget-failover/repository-routing.ts": 483,
  ".github/actions/reconcile-ci-budget-failover/state-machine.ts": 536,
  ".github/actions/repin-actions-lock/official-tags.cjs": 560,
  ".github/actions/repin-actions-lock/relock.sh": 515,
  ".github/actions/report-lane-outcome/classify.cjs": 484,
  ".github/actions/request-lane-token/mint.sh": 406,
  ".github/actions/resolve-codeql-scan/resolve.mjs": 836,
  ".github/actions/resolve-pr-review-trigger/resolve.mjs": 440,
  ".github/actions/resolve-zizmor-config/merge-config.mjs": 585,
  ".github/actions/run-ad-hoc-agent-ops/prepare.mjs": 480,
  ".github/actions/run-ad-hoc-agent-ops/publish.mjs": 515,
  ".github/actions/run-automation-core/install-check-tools.sh": 405,
  ".github/actions/run-preview-deploy/adapters/cloudflare-workers-assets.mjs": 469,
  ".github/actions/setup-api-budget/rate-guard.mjs": 654,
  ".github/scripts/automation-admission-ops.mjs": 522,
  ".github/scripts/automation-pr-review-ops.mjs": 595,
  ".github/scripts/automation-pr-review-state.mjs": 975,
  ".github/scripts/automation-red-main-ops.mjs": 752,
  ".github/scripts/automation-work-ops.mjs": 489,
  ".github/scripts/automation-work-queue.mjs": 949,
  ".github/scripts/automation-work-triage-ops.mjs": 497,
  ".github/scripts/caller-breaks.cjs": 571,
  ".github/scripts/check-private-callers.cjs": 675,
  ".github/scripts/partitioned-leg-ops.mjs": 438,
});

function checkWorkflowSizes(dir, maxBytes = MAX_WORKFLOW_BYTES) {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/u.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const oversized = [];
  for (const entry of entries) {
    const size = fs.statSync(path.join(dir, entry.name)).size;
    if (size > maxBytes) {
      oversized.push({ name: entry.name, size });
    }
  }
  return { count: entries.length, oversized };
}

function countLines(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  if (content === "") return 0;
  return content.replace(/\r?\n$/u, "").split(/\r?\n/u).length;
}

function collectProductionScripts(roots) {
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(fullPath);
        continue;
      }
      if (
        entry.isFile() &&
        SCRIPT_EXTENSIONS.has(path.extname(entry.name)) &&
        !TEST_OR_HARNESS_RE.test(entry.name)
      ) {
        files.push(fullPath);
      }
    }
  };
  for (const root of roots) walk(root);
  return files.sort((a, b) => a.localeCompare(b));
}

function checkScriptLineCounts({
  repoRoot,
  roots,
  maxLines = MAX_SCRIPT_LINES,
  legacyLineLimits = LEGACY_SCRIPT_LINE_LIMITS,
}) {
  const files = collectProductionScripts(roots);
  const violations = [];
  for (const fullPath of files) {
    const rel = path.relative(repoRoot, fullPath).replace(/\\/gu, "/");
    const lines = countLines(fullPath);
    const limit = Object.hasOwn(legacyLineLimits, rel) ? legacyLineLimits[rel] : maxLines;
    if (lines > limit) {
      violations.push({ rel, lines, limit });
    }
  }
  return { count: files.length, violations };
}

test("every workflow file stays under the 400,000-byte ceiling", () => {
  const { count, oversized } = checkWorkflowSizes(WORKFLOWS_DIR);
  assert.ok(count > 0, "expected at least one workflow file");
  assert.deepEqual(
    oversized,
    [],
    oversized
      .map(
        ({ name, size }) =>
          `.github/workflows/${name} is ${size} bytes, over the ${MAX_WORKFLOW_BYTES}-byte limit ` +
          "(GitHub caps workflow files at 500 KB); move inline step scripts into .github/actions/",
      )
      .join("\n"),
  );
});

test("checkWorkflowSizes accepts a workflow at the ceiling and rejects one byte over", () => {
  const dir = makeTemporaryDirectory("workflow-file-size-");
  fs.writeFileSync(path.join(dir, "at-limit.yml"), "a".repeat(100));
  fs.writeFileSync(path.join(dir, "over-limit.yaml"), "b".repeat(101));
  fs.writeFileSync(path.join(dir, "ignored.txt"), "c".repeat(500));

  const { count, oversized } = checkWorkflowSizes(dir, 100);
  assert.equal(count, 2);
  assert.deepEqual(oversized, [{ name: "over-limit.yaml", size: 101 }]);
});

test("every production script under .github/actions and .github/scripts respects the 400-line ratchet", () => {
  const { count, violations } = checkScriptLineCounts({
    repoRoot: REPO_ROOT,
    roots: SCRIPT_ROOTS,
  });
  assert.ok(count > 0, "expected production scripts under .github/actions and .github/scripts");
  assert.deepEqual(
    violations,
    [],
    violations
      .map(
        ({ rel, lines, limit }) =>
          `${rel} is ${lines} lines, exceeding the ${limit}-line ceiling; decompose along cohesive module seams`,
      )
      .join("\n"),
  );
});

test("checkScriptLineCounts enforces default 400-line and per-file legacy ratchet ceilings", () => {
  const dir = makeTemporaryDirectory("script-line-ratchet-");
  const scriptsDir = path.join(dir, ".github", "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(scriptsDir, "at-limit.mjs"), `${"a\n".repeat(10)}`);
  fs.writeFileSync(path.join(scriptsDir, "over-limit.mjs"), `${"a\n".repeat(11)}`);
  fs.writeFileSync(path.join(scriptsDir, "legacy-ok.mjs"), `${"a\n".repeat(15)}`);
  fs.writeFileSync(path.join(scriptsDir, "legacy-grew.mjs"), `${"a\n".repeat(16)}`);
  fs.writeFileSync(path.join(scriptsDir, "ignored.test.mjs"), `${"a\n".repeat(50)}`);

  const { count, violations } = checkScriptLineCounts({
    repoRoot: dir,
    roots: [scriptsDir],
    maxLines: 10,
    legacyLineLimits: {
      ".github/scripts/legacy-ok.mjs": 15,
      ".github/scripts/legacy-grew.mjs": 15,
    },
  });
  assert.equal(count, 4);
  assert.deepEqual(violations, [
    { rel: ".github/scripts/legacy-grew.mjs", lines: 16, limit: 15 },
    { rel: ".github/scripts/over-limit.mjs", lines: 11, limit: 10 },
  ]);
});
