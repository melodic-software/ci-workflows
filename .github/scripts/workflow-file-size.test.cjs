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
const MAX_LEGACY_SCRIPT_LINES = 1000;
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

const LEGACY_OVERSIZED_SCRIPT_FILES = new Set([
  ".github/actions/_review-verdict/verdict-schema.mjs",
  ".github/actions/_review-verdict/verify-verdict.mjs",
  ".github/actions/automerge-dependabot/fleet.cjs",
  ".github/actions/automerge-dependabot/gate.cjs",
  ".github/actions/automerge-dependabot/queue.cjs",
  ".github/actions/check-graphql-operations/check.cjs",
  ".github/actions/check-static-analysis/run.mjs",
  ".github/actions/check-static-analysis/tools/knip.mjs",
  ".github/actions/check-static-analysis/tools/package-deps.mjs",
  ".github/actions/check-static-analysis/tools/ruff.mjs",
  ".github/actions/check-trusted-trigger/check-trusted-trigger.mjs",
  ".github/actions/collect-review-standards/collect.mjs",
  ".github/actions/collect-unblock-context/collect.cjs",
  ".github/actions/delete-stale-branches/cleanup.mjs",
  ".github/actions/pr-require-checks/check-queue-holds/check.mjs",
  ".github/actions/publish-stage-telemetry/stage-payload.mjs",
  ".github/actions/publish-sync-pr/publish-pr.cjs",
  ".github/actions/publish-work-result/publish.mjs",
  ".github/actions/reconcile-ci-budget-failover/policy.ts",
  ".github/actions/reconcile-ci-budget-failover/repository-routing.ts",
  ".github/actions/reconcile-ci-budget-failover/state-machine.ts",
  ".github/actions/repin-actions-lock/official-tags.cjs",
  ".github/actions/repin-actions-lock/relock.sh",
  ".github/actions/report-lane-outcome/classify.cjs",
  ".github/actions/request-lane-token/mint.sh",
  ".github/actions/resolve-codeql-scan/resolve.mjs",
  ".github/actions/resolve-pr-review-trigger/resolve.mjs",
  ".github/actions/resolve-zizmor-config/merge-config.mjs",
  ".github/actions/run-ad-hoc-agent-ops/prepare.mjs",
  ".github/actions/run-ad-hoc-agent-ops/publish.mjs",
  ".github/actions/run-automation-core/install-check-tools.sh",
  ".github/actions/run-preview-deploy/adapters/cloudflare-workers-assets.mjs",
  ".github/actions/setup-api-budget/rate-guard.mjs",
  ".github/scripts/automation-admission-ops.mjs",
  ".github/scripts/automation-pr-review-ops.mjs",
  ".github/scripts/automation-pr-review-state.mjs",
  ".github/scripts/automation-red-main-ops.mjs",
  ".github/scripts/automation-work-ops.mjs",
  ".github/scripts/automation-work-queue.mjs",
  ".github/scripts/automation-work-triage-ops.mjs",
  ".github/scripts/caller-breaks.cjs",
  ".github/scripts/check-private-callers.cjs",
  ".github/scripts/partitioned-leg-ops.mjs",
]);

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
  maxLegacyLines = MAX_LEGACY_SCRIPT_LINES,
  legacyAllowlist = LEGACY_OVERSIZED_SCRIPT_FILES,
}) {
  const files = collectProductionScripts(roots);
  const violations = [];
  for (const fullPath of files) {
    const rel = path.relative(repoRoot, fullPath).replace(/\\/gu, "/");
    const lines = countLines(fullPath);
    const limit = legacyAllowlist.has(rel) ? maxLegacyLines : maxLines;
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

test("checkScriptLineCounts enforces default 400-line and legacy 1000-line ceilings", () => {
  const dir = makeTemporaryDirectory("script-line-ratchet-");
  const scriptsDir = path.join(dir, ".github", "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(scriptsDir, "at-limit.mjs"), `${"a\n".repeat(10)}`);
  fs.writeFileSync(path.join(scriptsDir, "over-limit.mjs"), `${"a\n".repeat(11)}`);
  fs.writeFileSync(path.join(scriptsDir, "legacy-ok.mjs"), `${"a\n".repeat(20)}`);
  fs.writeFileSync(path.join(scriptsDir, "legacy-too-big.mjs"), `${"a\n".repeat(21)}`);
  fs.writeFileSync(path.join(scriptsDir, "ignored.test.mjs"), `${"a\n".repeat(50)}`);

  const { count, violations } = checkScriptLineCounts({
    repoRoot: dir,
    roots: [scriptsDir],
    maxLines: 10,
    maxLegacyLines: 20,
    legacyAllowlist: new Set([
      ".github/scripts/legacy-ok.mjs",
      ".github/scripts/legacy-too-big.mjs",
    ]),
  });
  assert.equal(count, 4);
  assert.deepEqual(violations, [
    { rel: ".github/scripts/legacy-too-big.mjs", lines: 21, limit: 20 },
    { rel: ".github/scripts/over-limit.mjs", lines: 11, limit: 10 },
  ]);
});
