"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const COMPUTE_KEY_SH = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "setup-check-tool-cache",
  "compute-key.sh",
);
const COMPUTE_KEY_MJS = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "setup-check-tool-cache",
  "compute-cache-key.mjs",
);

const action = parseWorkflow(
  fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "actions",
      "setup-check-tool-cache",
      "action.yml",
    ),
    "utf8",
  ),
);

function runs(stepName, context) {
  const step = action.runs.steps.find((s) => s.name === stepName);
  const expression = String(step.if)
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(
      "format('refs/heads/{0}', github.event.repository.default_branch)",
      JSON.stringify(`refs/heads/${context.defaultBranch}`),
    )
    .replace(/inputs\.mode/gu, JSON.stringify(context.mode))
    .replace(/inputs\.cache-hit/gu, JSON.stringify(context.cacheHit ?? "false"))
    .replace(
      "contains(',pull_request,merge_group,schedule,', format(',{0},', github.event_name))",
      String(
        ["pull_request", "merge_group", "schedule"].includes(context.event),
      ),
    )
    .replace(
      "startsWith(github.event_name, 'pull_request')",
      String(context.event.startsWith("pull_request")),
    )
    .replace(/github\.event_name/gu, JSON.stringify(context.event))
    .replace(/github\.ref\b/gu, JSON.stringify(context.ref))
    .replaceAll("==", "===")
    .replaceAll("!===", "!==")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z0-9/_=!&|()-]+$/u, expression);
  return Function(`return Boolean(${expression});`)();
}

const RESTORE = "Restore shared check tool cache";
const SAVE = "Save shared check tool cache";
const restore = (event, ref, defaultBranch = "main") =>
  runs(RESTORE, { mode: "restore", event, ref, defaultBranch });
const save = (event, ref, defaultBranch = "main") =>
  runs(SAVE, { mode: "save", event, ref, defaultBranch });

test("the shared tool cache is restored on pull_request, merge_group, default branch, or schedule", () => {
  assert.equal(restore("push", "refs/heads/main"), true);
  assert.equal(restore("schedule", "refs/heads/main"), true);
  assert.equal(restore("schedule", "refs/heads/main", ""), true);
  assert.equal(restore("workflow_dispatch", "refs/heads/main"), true);
  assert.equal(restore("pull_request", "refs/pull/7/merge"), true);
  assert.equal(restore("pull_request_target", "refs/heads/main"), false);
  assert.equal(restore("pull_request_review", "refs/heads/main"), false);
  assert.equal(
    restore("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"),
    true,
  );
  assert.equal(restore("push", "refs/heads/feature"), false);
  assert.equal(restore("workflow_dispatch", "refs/heads/feature"), false);
});

test("the shared tool cache caches only verified release archives, never ci-workflows/bin", () => {
  for (const stepName of [RESTORE, SAVE]) {
    const step = action.runs.steps.find((s) => s.name === stepName);
    assert.equal(
      step.with.path,
      `\${{ runner.temp }}/ci-workflows-release-cache`,
      `${stepName} must cache only ci-workflows-release-cache`,
    );
    assert.doesNotMatch(
      String(step.with.path),
      /ci-workflows\/bin/u,
      `${stepName} must never cache ci-workflows/bin`,
    );
  }
});

test("the shared tool cache is saved only on the default branch or a schedule", () => {
  assert.equal(save("push", "refs/heads/main"), true);
  assert.equal(save("schedule", "refs/heads/main"), true);
  assert.equal(save("schedule", "refs/heads/main", ""), true);
  assert.equal(save("pull_request", "refs/pull/7/merge"), false);
  assert.equal(save("pull_request_target", "refs/heads/main"), false);
  assert.equal(save("push", "refs/heads/feature"), false);
  assert.equal(save("workflow_dispatch", "refs/heads/main"), true);
  assert.equal(save("pull_request_review", "refs/heads/main"), false);
  assert.equal(
    save("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"),
    false,
  );
  assert.equal(save("workflow_dispatch", "refs/heads/feature"), false);
});

test("an exact cache hit is not saved again", () => {
  assert.equal(
    runs(SAVE, {
      mode: "save",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
      cacheHit: "true",
    }),
    false,
  );
});

test("save mode never restores", () => {
  assert.equal(
    runs(RESTORE, {
      mode: "save",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
    }),
    false,
  );
});

test("restore mode never saves", () => {
  assert.equal(
    runs(SAVE, {
      mode: "restore",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
    }),
    false,
  );
});

test("setup-check-tool-cache computes key via compute-key.sh without calling ensure-node before restore", () => {
  const restoreIndex = action.runs.steps.findIndex((s) => s.name === RESTORE);
  assert.ok(restoreIndex > 0, "restore step exists after key computation");
  for (const step of action.runs.steps.slice(0, restoreIndex)) {
    assert.doesNotMatch(
      String(step.run ?? ""),
      /ensure-node\.sh/u,
      "setup-check-tool-cache must not invoke ensure-node.sh unconditionally before restore",
    );
  }
  const keyStep = action.runs.steps.find((s) => s.id === "key");
  assert.ok(keyStep, "key step exists");
  assert.match(String(keyStep.run ?? ""), /compute-key\.sh/u);
});

test("compute-cache-key manifest includes pinned Node and uv versions", async () => {
  const { collectToolPinManifest } = await import(
    pathToFileURL(COMPUTE_KEY_MJS).href
  );
  const manifest = collectToolPinManifest(REPO_ROOT);
  assert.match(manifest["node.version"] ?? "", /^\d+\.\d+\.\d+$/u);
  assert.match(manifest["setup-uv.version"] ?? "", /^\d+\.\d+\.\d+$/u);
  assert.match(manifest["setup-uv.checksum"] ?? "", /^[0-9a-f]{64}$/u);
});

test("compute-key.sh rejects GITHUB_WORKSPACE-resident node binaries and runs on verified non-workspace system node", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compute-key-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const wsBin = path.join(tmp, "workspace", "bin");
  const sysBin = path.join(tmp, "sys", "bin");
  const marker = path.join(tmp, "poison.hit");
  const githubOutput = path.join(tmp, "github.out");
  fs.mkdirSync(wsBin, { recursive: true });
  fs.mkdirSync(sysBin, { recursive: true });
  fs.writeFileSync(githubOutput, "");
  fs.writeFileSync(
    path.join(wsBin, "node"),
    `#!/usr/bin/env bash\necho poisoned > "${marker}"\necho v24.99.0\n`,
    { mode: 0o755 },
  );
  fs.symlinkSync(process.execPath, path.join(sysBin, "node"));
  const res = spawnSync("bash", [COMPUTE_KEY_SH], {
    encoding: "utf8",
    env: {
      PATH: `${wsBin}:${sysBin}:${process.env.PATH}`,
      GITHUB_WORKSPACE: path.join(tmp, "workspace"),
      GITHUB_OUTPUT: githubOutput,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      RUNNER_TEMP: tmp,
    },
  });
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  assert.equal(
    fs.existsSync(marker),
    false,
    "workspace node must never be executed",
  );
  assert.match(
    fs.readFileSync(githubOutput, "utf8"),
    /^cache-key=run-checks-tools-Linux-X64-v1-[0-9a-f]{16}$/mu,
  );
});

test("setup-uv, check-jsonschema, and check-static-analysis reuse ci-workflows-release-cache for uv python and wheels without actions/cache", () => {
  const expectedPythonDir = `\${{ runner.temp }}/ci-workflows-release-cache/uv-python`;
  const expectedCacheDir = `\${{ runner.temp }}/ci-workflows-release-cache/uv-cache`;
  const setupUv = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "actions", "setup-uv", "action.yml"),
      "utf8",
    ),
  );
  const uvStep = setupUv.runs.steps.find((s) =>
    String(s.uses ?? "").startsWith("astral-sh/setup-uv@"),
  );
  assert.ok(uvStep, "setup-uv step exists");
  assert.equal(String(uvStep.with["enable-cache"]), "false");
  assert.equal(uvStep.env?.UV_PYTHON_INSTALL_DIR, expectedPythonDir);
  assert.equal(uvStep.env?.UV_CACHE_DIR, expectedCacheDir);

  for (const rel of [
    ".github/actions/check-jsonschema/action.yml",
    ".github/actions/check-static-analysis/action.yml",
  ]) {
    const doc = parseWorkflow(
      fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"),
    );
    const step = doc.runs.steps.find((s) => s.env?.UV_CACHE_DIR !== undefined);
    assert.ok(step, `${rel} sets UV_CACHE_DIR`);
    assert.equal(step.env.UV_CACHE_DIR, expectedCacheDir, rel);
    assert.equal(step.env.UV_PYTHON_INSTALL_DIR, expectedPythonDir, rel);
  }
});
