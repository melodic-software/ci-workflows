"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const COMPUTE_KEY_SH = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "setup-check-tool-cache",
  "compute-key.sh",
);

const action = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "..", "actions", "setup-check-tool-cache", "action.yml"),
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
      /steps\.prewarm\.outputs\.incomplete/gu,
      JSON.stringify(context.prewarmIncomplete ?? ""),
    )
    .replace(
      "contains(',pull_request,merge_group,schedule,', format(',{0},', github.event_name))",
      String(["pull_request", "merge_group", "schedule"].includes(context.event)),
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
const PREWARM = "Pre-warm repo-code tool cache on default-branch cache miss";
const SAVE = "Save shared check tool cache";
const restore = (event, ref, defaultBranch = "main") =>
  runs(RESTORE, { mode: "restore", event, ref, defaultBranch });
const prewarm = (event, ref, defaultBranch = "main", extra = {}) =>
  runs(PREWARM, { mode: "save", event, ref, defaultBranch, ...extra });
const save = (event, ref, defaultBranch = "main", extra = {}) =>
  runs(SAVE, { mode: "save", event, ref, defaultBranch, ...extra });

test("the shared tool cache is restored on pull_request, merge_group, default branch, or schedule", () => {
  assert.equal(restore("push", "refs/heads/main"), true);
  assert.equal(restore("schedule", "refs/heads/main"), true);
  assert.equal(restore("schedule", "refs/heads/main", ""), true);
  assert.equal(restore("workflow_dispatch", "refs/heads/main"), true);
  assert.equal(restore("pull_request", "refs/pull/7/merge"), true);
  assert.equal(restore("pull_request_target", "refs/heads/main"), false);
  assert.equal(restore("pull_request_review", "refs/heads/main"), false);
  assert.equal(restore("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"), true);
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
  assert.equal(save("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"), false);
  assert.equal(save("workflow_dispatch", "refs/heads/feature"), false);
  assert.equal(save("push", "refs/heads/main", "main", { prewarmIncomplete: "true" }), false);
  assert.equal(save("push", "refs/heads/main", "main", { prewarmIncomplete: "false" }), true);
});

test("pre-warm runs only in save mode on default-branch or schedule cache miss and parses exact action pins", () => {
  assert.equal(prewarm("push", "refs/heads/main"), true);
  assert.equal(prewarm("schedule", "refs/heads/main"), true);
  assert.equal(prewarm("pull_request", "refs/pull/7/merge"), false);
  assert.equal(prewarm("merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"), false);
  assert.equal(prewarm("push", "refs/heads/main", "main", { cacheHit: "true" }), false);
  assert.equal(
    runs(PREWARM, {
      mode: "restore",
      event: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
    }),
    false,
  );

  const prewarmSh = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "setup-check-tool-cache",
    "prewarm-repo-tools.sh",
  );
  const res = spawnSync("bash", [prewarmSh], {
    encoding: "utf8",
    env: {
      ...process.env,
      RUNNER_TEMP: makeTemporaryDirectory("prewarm-pins-"),
      PREWARM_PRINT_PINS: "true",
    },
  });
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const parsed = Object.fromEntries(
    res.stdout
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  const lychee = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "actions", "install-lychee", "action.yml"),
      "utf8",
    ),
  );
  const shfmt = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "actions", "shfmt", "action.yml"), "utf8"),
  );
  assert.equal(parsed["lychee.version"], String(lychee.inputs.version.default));
  assert.equal(parsed["lychee.sha256"], String(lychee.inputs.sha256.default));
  assert.equal(parsed["shfmt.version"], String(shfmt.inputs.version.default));
  assert.equal(parsed["shfmt.sha256"], String(shfmt.inputs.sha256.default));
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
    "../actions/setup-check-tool-cache/compute-cache-key.mjs"
  );
  const manifest = collectToolPinManifest(REPO_ROOT);
  assert.match(manifest["node.version"] ?? "", /^\d+\.\d+\.\d+$/u);
  assert.match(manifest["setup-uv.version"] ?? "", /^\d+\.\d+\.\d+$/u);
  assert.match(manifest["setup-uv.checksum"] ?? "", /^[0-9a-f]{64}$/u);
});

test("compute-cache-key manifest covers zizmor and the Linux ARM64 digests", async () => {
  const { collectToolPinManifest } = await import(
    "../actions/setup-check-tool-cache/compute-cache-key.mjs"
  );
  const manifest = collectToolPinManifest(REPO_ROOT);
  const pinned = [
    "actionlint",
    "editorconfig-checker",
    "gitleaks",
    "shellcheck",
    "typos",
    "zizmor",
  ].map((name) => {
    const { inputs, runs } = parseWorkflow(
      fs.readFileSync(path.join(REPO_ROOT, ".github", "actions", name, "action.yml"), "utf8"),
    );
    const digests = runs.steps.flatMap(({ env }) => env?.SHA256_ARM64 ?? []);
    return [name, inputs.version.default, [...new Set(digests)].join(",")];
  });
  assert.deepEqual(
    pinned.map(([name]) => [name, manifest[`${name}.version`], manifest[`${name}.sha256-arm64`]]),
    pinned,
  );
  const osv = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "osv-scanner-pin.json"), "utf8"),
  );
  assert.equal(manifest["osv-scanner.binary-arm64.sha256"], osv.binaryArm64.sha256);
  assert.equal(manifest["osv-scanner.verifier-arm64.sha256"], osv.verifierArm64.sha256);
  assert.match(manifest["setup-uv.checksum-arm64"] ?? "", /^[0-9a-f]{64}$/u);
  assert.notEqual(manifest["setup-uv.checksum-arm64"], manifest["setup-uv.checksum"]);
});

test("compute-cache-key reports the first broken pin in manifest order", async () => {
  const { collectToolPinManifest } = await import(
    "../actions/setup-check-tool-cache/compute-cache-key.mjs"
  );
  const root = makeTemporaryDirectory("compute-key-pins-");
  const actionFile = (name) => path.join(".github", "actions", name, "action.yml");
  for (const file of [
    ".node-version",
    "package-lock.json",
    path.join(".github", "osv-scanner-pin.json"),
    ...[
      "actionlint",
      "check-comment-lint",
      "check-jsonschema",
      "editorconfig-checker",
      "gitleaks",
      "install-lychee",
      "setup-uv",
      "shellcheck",
      "shfmt",
      "typos",
      "zizmor",
    ].map(actionFile),
  ]) {
    fs.cpSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
  assert.deepEqual(collectToolPinManifest(root), collectToolPinManifest(REPO_ROOT));
  const breakPins = (name, message) => {
    fs.writeFileSync(path.join(root, actionFile(name)), "");
    assert.throws(() => collectToolPinManifest(root), {
      message: `${message} in ${path.join(root, actionFile(name))}`,
    });
  };
  breakPins("typos", "Missing input 'version'");
  breakPins("shellcheck", "Missing input 'version'");
  breakPins("setup-uv", "Missing setup-uv version");
  breakPins("gitleaks", "Missing input 'version'");
});

test("compute-key.sh rejects GITHUB_WORKSPACE-resident node binaries and runs on verified non-workspace system node", () => {
  const tmp = makeTemporaryDirectory("compute-key-test-");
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
  assert.equal(fs.existsSync(marker), false, "workspace node must never be executed");
  assert.match(
    fs.readFileSync(githubOutput, "utf8"),
    /^compatible-prefix=run-checks-tools-Linux-X64-v1-$/mu,
  );
  assert.match(
    fs.readFileSync(githubOutput, "utf8"),
    /^cache-key=run-checks-tools-Linux-X64-v2-[0-9a-f]{16}$/mu,
  );
});

function writeFakeNode(file, version, marker) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "$0" >"${marker}"\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
}

function computeKeyWithoutNodeOnPath(prepare) {
  const tmp = makeTemporaryDirectory("compute-key-fallback-");
  const bin = path.join(tmp, "bin");
  const marker = path.join(tmp, "node.used");
  const githubOutput = path.join(tmp, "github.out");
  const linked = spawnSync(
    "bash",
    [
      "-c",
      'mkdir -p "$1" && for tool in bash dirname readlink sort tr; do ln -s "$(type -P "$tool")" "$1/$tool"; done',
      "_",
      bin,
    ],
    { encoding: "utf8" },
  );
  assert.equal(linked.status, 0, linked.stderr);
  prepare(tmp, marker);
  const res = spawnSync(path.join(bin, "bash"), [COMPUTE_KEY_SH], {
    encoding: "utf8",
    env: {
      PATH: bin,
      HOME: path.join(tmp, "home"),
      GITHUB_OUTPUT: githubOutput,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      RUNNER_TEMP: tmp,
      RUNNER_TOOL_CACHE: path.join(tmp, "tool-cache"),
    },
  });
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  assert.match(
    fs.readFileSync(githubOutput, "utf8"),
    /^cache-key=run-checks-tools-Linux-X64-v2-[0-9a-f]{16}$/mu,
  );
  return path.relative(tmp, fs.readFileSync(marker, "utf8").trim());
}

test("compute-key.sh falls back to the pinned tool-cache node and accepts major 18", () => {
  const pinned = fs
    .readFileSync(path.join(REPO_ROOT, ".node-version"), "utf8")
    .trim()
    .replace(/^v/u, "");
  const used = computeKeyWithoutNodeOnPath((tmp, marker) => {
    const root = path.join(tmp, "tool-cache", "node", pinned);
    writeFakeNode(path.join(root, "x64", "bin", "node"), "v18.0.0", marker);
    fs.writeFileSync(path.join(root, "x64.complete"), "");
  });
  assert.equal(used, `tool-cache/node/${pinned}/x64/bin/node`);
});

test("compute-key.sh falls back to the newest mise node of at least major 18", () => {
  const installs = "home/.local/share/mise/installs/node";
  const used = computeKeyWithoutNodeOnPath((tmp, marker) => {
    const node = (dir) => path.join(tmp, installs, dir, "bin", "node");
    writeFakeNode(node("9.0.0"), "v20.0.0", marker);
    writeFakeNode(node("20.1.0"), "v20.1.0", marker);
    writeFakeNode(node("22.0.0"), "v17.9.9", marker);
  });
  assert.equal(used, `${installs}/20.1.0/bin/node`);
});

test("setup-uv, check-jsonschema, and check-static-analysis reuse ci-workflows-release-cache for uv python and wheels without actions/cache", () => {
  const expectedPythonDir = `\${{ runner.temp }}/ci-workflows-release-cache/uv-python`;
  const expectedCacheDir = `\${{ runner.temp }}/ci-workflows-release-cache/uv-cache`;
  const setupUv = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "actions", "setup-uv", "action.yml"), "utf8"),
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
    const doc = parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
    const step = doc.runs.steps.find((s) => s.env?.UV_CACHE_DIR !== undefined);
    assert.ok(step, `${rel} sets UV_CACHE_DIR`);
    assert.equal(step.env.UV_CACHE_DIR, expectedCacheDir, rel);
    assert.equal(step.env.UV_PYTHON_INSTALL_DIR, expectedPythonDir, rel);
  }
});

for (const [outcome, hit, matched, expected, primary = "exact-key"] of [
  ["success", "true", "exact-key", "exact"],
  ["success", "false", "other-key", "fallback"],
  ["success", "", "", "miss"],
  ["success", "false", "", "miss"],
  ["success", "false", "", "disabled", ""],
  ["skipped", "", "", "disabled"],
  ["failure", "", "", ""],
  ["cancelled", "", "", ""],
]) {
  test(`shared restore ${outcome} with hit '${hit}' and key '${matched}' reports '${expected}'`, () => {
    const expression = action.outputs["restore-outcome"]?.value;
    assert.ok(expression, "expose restore-outcome");
    const resolved = expression
      .trim()
      .slice(3, -2)
      .replaceAll("steps.restore.outcome", JSON.stringify(outcome))
      .replaceAll("steps.restore.outputs.cache-primary-key", JSON.stringify(primary))
      .replaceAll("steps.restore.outputs.cache-hit", JSON.stringify(hit))
      .replaceAll("steps.restore.outputs.cache-matched-key", JSON.stringify(matched));
    assert.match(resolved, /^[\s"'a-z=_&|()-]+$/u);
    assert.equal(Function(`return (${resolved});`)(), expected);
    assert.equal(
      action.outputs["matched-key"].value,
      `\${{ steps.restore.outputs.cache-matched-key }}`,
    );
  });
}

test("Core, Single and repo code share the writer's key and ordered OS/arch-compatible restore prefixes", async () => {
  const { computeToolCacheKey } = await import(
    "../actions/setup-check-tool-cache/compute-cache-key.mjs"
  );
  const restoreStep = action.runs.steps.find((step) => step.id === "restore");
  const saveStep = action.runs.steps.find((step) => step.name === SAVE);
  assert.equal(saveStep.with.key, `\${{ inputs.cache-key }}`);
  assert.equal(restoreStep.with.key, `\${{ steps.key.outputs.cache-key }}`);
  assert.deepEqual(restoreStep.with["restore-keys"].trim().split("\n"), [
    `\${{ steps.key.outputs.restore-prefix }}`,
    `\${{ steps.key.outputs.compatible-prefix }}`,
  ]);
  for (const runnerArch of ["ARM64", "X64"]) {
    const { cacheKey, restorePrefix, compatiblePrefix } = computeToolCacheKey({
      runnerOs: "Linux",
      runnerArch,
    });
    assert.ok(cacheKey.startsWith(restorePrefix));
    assert.equal(restorePrefix, `run-checks-tools-Linux-${runnerArch}-v2-`);
    assert.equal(compatiblePrefix, `run-checks-tools-Linux-${runnerArch}-v1-`);
  }
  for (const name of ["run-checks", "_run-checks-single", "_run-repo-code-checks"]) {
    const workflow = parseWorkflow(
      fs.readFileSync(path.join(__dirname, "../workflows", `${name}.yml`), "utf8"),
    );
    const job = workflow.jobs[name.replace(/^_/u, "")];
    const steps = job.steps.flatMap((step) => step.parallel ?? step);
    const restore = steps.find((step) => step.id === "tool_cache");
    assert.equal(restore.uses, "$/.github/actions/setup-check-tool-cache");
    const save = steps.find((step) => step.with?.mode === "save");
    if (name === "run-checks") {
      assert.equal(save.with["cache-key"], `\${{ steps.tool_cache.outputs.cache-key }}`);
      assert.equal(save.with["cache-hit"], `\${{ steps.tool_cache.outputs.cache-hit }}`);
    } else {
      assert.equal(job["cache-mode"], "read");
      assert.equal(save, undefined);
    }
  }
});
