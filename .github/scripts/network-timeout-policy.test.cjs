"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const root = path.join(__dirname, "..", "..");

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function occurrences(content, pattern) {
  return [...content.matchAll(pattern)].length;
}

test("immutable release assets have a bounded exponential retry budget", () => {
  for (const [name, content, expected] of [
    ["zizmor", read(".github/workflows/pr-audit-workflows.yml"), 0],
    ["standards sync", read(".github/workflows/sync-standards.yml"), 0],
    ["go quality linux", read(".github/workflows/pr-run-checks-go.yml"), 0],
    [
      "go quality windows",
      read(".github/actions/install-golangci-lint/install-windows.ps1"),
      1,
    ],
    ["shared installer", read(".github/actions/_shared/install-release.sh"), 1],
    [
      "Node installer",
      read(".github/actions/setup-pinned-node/install-node.sh"),
      1,
    ],
  ]) {
    assert.equal(
      occurrences(content, /--connect-timeout 10 --max-time 120/gu),
      expected,
      name,
    );
    assert.equal(
      occurrences(
        content,
        /--retry 8 --retry-all-errors --retry-max-time 300/gu,
      ),
      expected,
      name,
    );
    assert.doesNotMatch(content, /--retry-delay/u, name);
  }

  for (const [name, content, expected] of [
    ["standards sync npm", read(".github/workflows/sync-standards.yml"), 2],
    [
      "managed-files-guard npm",
      read(".github/actions/check-managed-files/action.yml"),
      1,
    ],
    [
      "check-workflow-naming npm",
      read(".github/actions/check-workflow-naming/install-deps.ts"),
      1,
    ],
    [
      "check-workflow-policies npm",
      read(".github/actions/check-workflow-policies/run.ts"),
      1,
    ],
  ]) {
    assert.equal(
      occurrences(content, /--fetch-retries=8 --fetch-retry-mintimeout=1000/gu),
      expected,
      name,
    );
  }
});

test("every shared-installer consumer caches its verified release asset", () => {
  const actionsRoot = path.join(root, ".github", "actions");
  const cachedActions = [];
  for (const dir of fs.readdirSync(actionsRoot)) {
    const file = path.join(actionsRoot, dir, "action.yml");
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, "utf8");
    const installs = occurrences(
      content,
      /run: bash "\$GITHUB_ACTION_PATH\/\.\.\/_shared\/install-release\.sh"/gu,
    );
    if (installs === 0) continue;
    cachedActions.push(dir);
    assert.equal(
      occurrences(
        content,
        /ASSET_CACHE_DIR: \$\{\{ runner\.temp \}\}\/ci-workflows-release-cache\//gu,
      ),
      installs,
      `${dir}: every install-release.sh step must set ASSET_CACHE_DIR`,
    );
    const steps = parseWorkflow(content).runs.steps;
    assert.ok(
      steps.every(
        (step) => !String(step.uses ?? "").startsWith("actions/cache@"),
      ),
      `${dir}: the combined actions/cache step saves on every ref`,
    );
    for (const [pattern, kind] of [
      [
        /uses: actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6\.1\.0/gu,
        "restore",
      ],
      [
        /uses: actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6\.1\.0/gu,
        "save",
      ],
    ]) {
      assert.equal(
        occurrences(content, pattern),
        installs,
        `${dir}: every cached install needs one pinned actions/cache/${kind} step`,
      );
    }
    steps.forEach((install, index) => {
      if (!/_shared\/install-release\.sh/u.test(String(install.run ?? ""))) {
        return;
      }
      const cacheDir = install.env.ASSET_CACHE_DIR;
      const restore = steps
        .slice(0, index)
        .find(
          (step) =>
            String(step.uses).startsWith("actions/cache/restore@") &&
            step.with.path === cacheDir,
        );
      assert.ok(restore, `${dir}: no restore before installing ${cacheDir}`);
      assert.match(
        restore.id ?? "",
        /^[a-z][a-z0-9-]*$/u,
        `${dir}: restore id`,
      );
      assert.match(
        restore.with.key,
        /^[a-z-]+-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ inputs\.[a-z-]*version \}\}-\$\{\{ (?:runner\.os == 'Windows' && inputs\.windows-sha256 \|\| )?inputs\.[a-z-]*sha256 \}\}$/u,
        `${dir}: every cache key must pin os, arch, version, and sha256`,
      );
      const save = steps[index + 1];
      assert.ok(
        String(save?.uses).startsWith("actions/cache/save@"),
        `${dir}: the save must directly follow the install of ${cacheDir}`,
      );
      assert.equal(save.with.path, cacheDir, `${dir}: save path`);
      assert.equal(
        save.with.key,
        `\${{ steps.${restore.id}.outputs.cache-primary-key }}`,
        `${dir}: save key`,
      );
      const localId = restore.id.replace(/-cache$/u, "-local");
      const localStep = steps
        .slice(0, index)
        .find(
          (step) =>
            step.id === localId &&
            /_shared\/check-cached-asset\.sh/u.test(String(step.run ?? "")),
        );
      assert.ok(
        localStep,
        `${dir}: restore step ${restore.id} must be preceded by ${localId} running _shared/check-cached-asset.sh`,
      );
      assert.equal(
        localStep.env?.EVENT_NAME,
        `\${{ github.event_name }}`,
        `${dir}: ${localId} must pass EVENT_NAME`,
      );
      assert.equal(
        localStep.env?.GITHUB_REF,
        `\${{ github.ref }}`,
        `${dir}: ${localId} must pass GITHUB_REF`,
      );
      assert.equal(
        localStep.env?.DEFAULT_BRANCH,
        `\${{ github.event.repository.default_branch }}`,
        `${dir}: ${localId} must pass DEFAULT_BRANCH`,
      );
      const expectedRestoreIf = `\${{ steps.${localId}.outputs.should-restore == 'true' }}`;
      const expectedSaveIf = `\${{ steps.${localId}.outputs.should-save == 'true' && steps.${restore.id}.outputs.cache-hit != 'true' }}`;
      assert.match(
        cacheDir,
        /^\$\{\{ runner\.temp \}\}\/ci-workflows-release-cache\/[a-z0-9-]+$/u,
        `${dir}: cache path must be under ci-workflows-release-cache`,
      );
      assert.doesNotMatch(
        cacheDir,
        /ci-workflows\/bin/u,
        `${dir}: must never cache ci-workflows/bin`,
      );
      assert.equal(
        save.if,
        expectedSaveIf,
        `${dir}: save must delegate cache policy to ${localId}.outputs.should-save and skip on cache hit (got: ${save.if})`,
      );
      assert.equal(
        restore.if,
        expectedRestoreIf,
        `${dir}: restore must delegate cache policy to ${localId}.outputs.should-restore (got: ${restore.if})`,
      );
    });
  }
  assert.deepEqual(cachedActions.sort(), [
    "actionlint",
    "editorconfig-checker",
    "gitleaks",
    "install-lychee",
    "shellcheck",
    "shfmt",
    "typos",
    "zizmor",
  ]);
});

test("OSV native release downloads are bounded", () => {
  const workflow = read(".github/workflows/pr-scan-dependencies.yml");
  const install = read(".github/actions/osv-scanner/install.sh");
  assert.match(workflow, /uses: \$\/\.github\/actions\/osv-scanner/u);
  assert.equal(
    occurrences(install, /--connect-timeout 10 --max-time 180/gu),
    1,
  );
  assert.equal(
    occurrences(install, /--retry 8 --retry-all-errors --retry-max-time 360/gu),
    1,
  );
  assert.match(install, /download\(\)[\s\S]*?curl --fail/u);
  assert.doesNotMatch(workflow, /\bdocker\s+(?:run|pull|image|buildx)\b/iu);
  assert.doesNotMatch(install, /\bdocker\s+(?:run|pull|image|buildx)\b/iu);
});

test("Pulumi stack export has an explicit freshness boundary", () => {
  const guard = read(".github/actions/verify-pulumi-deploy-policy/guard.sh");

  assert.match(guard, /for attempt in 1 2/u);
  assert.match(
    guard,
    /timeout --signal=TERM --kill-after=5s 60s(?:[ \t]+|[ \t]*\\\r?\n[ \t]*)"\$pulumi_bin" api/u,
  );
  assert.match(
    guard,
    /timeout --signal=TERM --kill-after=5s 300s(?:[ \t]+|[ \t]*\\\r?\n[ \t]*)"\$pulumi_bin" stack export/u,
  );
});

test("Standards App attestation uses bounded fresh API reads", () => {
  const workflow = read(".github/workflows/sync-standards.yml");
  const attest = read(".github/actions/attest-standards-sync-app/attest.cjs");

  assert.match(
    workflow,
    /uses: \$\/\.github\/actions\/attest-standards-sync-app/u,
  );
  assert.match(attest, /const REQUEST_TIMEOUT_MILLISECONDS = 30_000;/u);
  assert.equal(
    occurrences(
      attest,
      /request: \{ timeout: REQUEST_TIMEOUT_MILLISECONDS \}/gu,
    ),
    1,
  );
  assert.equal(
    occurrences(
      attest,
      /abortSignalImpl\.timeout\(REQUEST_TIMEOUT_MILLISECONDS\)/gu,
    ),
    1,
  );
  assert.doesNotMatch(attest, /retryCount|requestWithRetry/iu);
});
