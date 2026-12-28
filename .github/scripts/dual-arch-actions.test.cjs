"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");

function readAction(name) {
  return parseWorkflow(fs.readFileSync(path.join(ACTIONS_DIR, name, "action.yml"), "utf8"));
}

test("all 8 cached install-release composite actions pin verified Linux ARM64 URLs and SHA-256 digests", () => {
  const actions = [
    { name: "actionlint", expectedInstalls: 2 },
    { name: "editorconfig-checker", expectedInstalls: 1 },
    { name: "gitleaks", expectedInstalls: 1 },
    { name: "install-lychee", expectedInstalls: 1, requireArm64Member: true },
    { name: "shellcheck", expectedInstalls: 1 },
    { name: "shfmt", expectedInstalls: 1 },
    { name: "typos", expectedInstalls: 1 },
    { name: "zizmor", expectedInstalls: 1 },
  ];

  for (const spec of actions) {
    const doc = readAction(spec.name);
    const inputCount = Object.keys(doc.inputs ?? {}).length;
    assert.ok(
      inputCount <= 7,
      `${spec.name}: input count ${inputCount} exceeds maxActionInputs (7)`,
    );
    const steps = doc.runs?.steps ?? [];
    const installs = steps.filter((s) => /_shared\/install-release\.sh/u.test(String(s.run ?? "")));
    assert.equal(installs.length, spec.expectedInstalls, spec.name);
    for (const step of installs) {
      assert.match(
        String(step.env?.URL_ARM64 ?? ""),
        /^https:\/\/github\.com\/.*(?:arm64|aarch64)/u,
        `${spec.name} (${step.name}): missing ARM64 URL`,
      );
      const arm64Sha = String(step.env?.SHA256_ARM64 ?? "");
      assert.match(
        arm64Sha,
        /^[0-9a-f]{64}$/u,
        `${spec.name} (${step.name}): SHA256_ARM64 must be a 64-hex digest`,
      );
      if (spec.requireArm64Member) {
        assert.match(
          String(step.env?.ARCHIVE_MEMBER_ARM64 ?? ""),
          /aarch64|arm64/u,
          `${spec.name}: missing ARCHIVE_MEMBER_ARM64`,
        );
      }
    }
    const localChecks = steps.filter((s) =>
      /_shared\/check-cached-asset\.sh/u.test(String(s.run ?? "")),
    );
    for (const step of localChecks) {
      assert.match(
        String(step.env?.SHA256_ARM64 ?? ""),
        /^[0-9a-f]{64}$/u,
        `${spec.name} (${step.name}): check-cached-asset step must pass SHA256_ARM64`,
      );
    }
  }
});

test("check-cached-asset.sh selects SHA256_ARM64 on Linux ARM64", () => {
  const script = path.join(ACTIONS_DIR, "_shared", "check-cached-asset.sh");
  const dir = makeTemporaryDirectory("check-cached-arm64-");
  const cacheDir = path.join(dir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const payload = Buffer.from("arm64-binary");
  fs.writeFileSync(path.join(cacheDir, "asset"), payload);
  const arm64Sha = crypto.createHash("sha256").update(payload).digest("hex");
  const x64Sha = "0".repeat(64);

  const runCheck = (arch) => {
    const out = path.join(dir, `out-${arch}`);
    fs.writeFileSync(out, "");
    execFileSync("bash", [script], {
      env: {
        PATH: process.env.PATH,
        BIN: "tool",
        SHA256: x64Sha,
        SHA256_ARM64: arm64Sha,
        CACHE_DIR: cacheDir,
        RUNNER_TEMP: dir,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: arch,
        GITHUB_OUTPUT: out,
      },
    });
    return Object.fromEntries(
      fs
        .readFileSync(out, "utf8")
        .trim()
        .split(/\r?\n/u)
        .map((line) => line.split("=")),
    );
  };

  assert.equal(runCheck("ARM64").hit, "true");
  assert.equal(runCheck("X64").hit, "false");
});

test("shell installers, setup-uv, and osv-scanner support Linux ARM64 with distinct verified digests", () => {
  const pin = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "osv-scanner-pin.json"), "utf8"),
  );
  assert.equal(pin.binaryArm64?.asset, "osv-scanner_linux_arm64");
  assert.equal(pin.binaryArm64?.platform, "linux/arm64");
  assert.match(String(pin.binaryArm64?.sha256 ?? ""), /^[0-9a-f]{64}$/u);
  assert.notEqual(pin.binaryArm64.sha256, pin.binary.sha256);
  assert.equal(pin.verifierArm64?.asset, "slsa-verifier-linux-arm64");
  assert.match(String(pin.verifierArm64?.sha256 ?? ""), /^[0-9a-f]{64}$/u);
  assert.notEqual(pin.verifierArm64.sha256, pin.verifier.sha256);

  const setupUv = fs.readFileSync(path.join(ACTIONS_DIR, "setup-uv", "action.yml"), "utf8");
  assert.match(setupUv, /Linux\/ARM64/u);

  const golangciInstall = fs.readFileSync(
    path.join(ACTIONS_DIR, "install-golangci-lint", "install-linux.sh"),
    "utf8",
  );
  assert.match(golangciInstall, /SHA256_ARM64="\$GOLANGCI_LINT_SHA256_ARM64"/u);
  assert.doesNotMatch(golangciInstall, /[0-9a-f]{64}/u);

  const estateExtras = readAction("check-estate-extras");
  assert.match(String(estateExtras.inputs?.["sqruff-sha256"]?.default ?? ""), /^[0-9a-f]{64}$/u);
  assert.match(
    String(estateExtras.runs?.steps?.[0]?.env?.SQRUFF_SHA256_ARM64 ?? ""),
    /^[0-9a-f]{64}$/u,
  );
  assert.notEqual(
    estateExtras.inputs["sqruff-sha256"].default,
    estateExtras.runs.steps[0].env.SQRUFF_SHA256_ARM64,
  );

  for (const rel of [
    "check-estate-extras/run.sh",
    "check-shfmt/run.sh",
    "install-gh-extension/install.sh",
    "repin-actions-lock/relock.sh",
    "install-golangci-lint/install-linux.sh",
    "run-automation-core/install-check-tools.sh",
    "check-static-analysis/install-golangci.sh",
    "check-static-analysis/install-hadolint.sh",
    "check-static-analysis/install-osv.sh",
    "check-static-analysis/install-sqruff.sh",
    "check-static-analysis/probe-tools.sh",
    "osv-scanner/install.sh",
    "bump-versions/install-tools.sh",
  ]) {
    const text = fs.readFileSync(path.join(ACTIONS_DIR, rel), "utf8");
    assert.match(text, /ARM64|aarch64|arm64/u, `${rel} must support Linux ARM64`);
  }
});

function listYamlFiles(root) {
  return fs
    .readdirSync(root, { recursive: true })
    .filter((entry) => {
      const parts = entry.split(path.sep);
      return (
        entry.endsWith(".yml") && !parts.includes("node_modules") && !parts.includes("fixtures")
      );
    })
    .map((entry) => path.join(root, entry));
}

function collectCacheSteps(doc) {
  const steps = [
    ...Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []),
    ...(doc.runs?.steps ?? []),
  ].flatMap((s) => s?.parallel ?? [s]);
  return steps.filter((s) => /^actions\/cache(?:\/\w+)?@/u.test(s?.uses ?? ""));
}

test("every actions/cache key across workflows and actions includes runner architecture", () => {
  const files = [
    ...listYamlFiles(path.join(REPO_ROOT, ".github", "workflows")),
    ...listYamlFiles(ACTIONS_DIR),
  ];
  for (const full of files) {
    const doc = parseWorkflow(fs.readFileSync(full, "utf8"));
    const rel = path.relative(REPO_ROOT, full);
    for (const step of collectCacheSteps(doc)) {
      const key = String(step.with?.key ?? "");
      assert.ok(
        key.includes("runner.arch") ||
          key.includes("steps.plan.outputs.") ||
          key.includes("steps.key.outputs.") ||
          /^\$\{\{ (?:steps\.[\w-]+\.outputs\.cache-primary-key|inputs\.cache-key) \}\}$/u.test(
            key,
          ),
        `${rel}: cache key "${key}" must include runner.arch`,
      );
    }
  }
});
