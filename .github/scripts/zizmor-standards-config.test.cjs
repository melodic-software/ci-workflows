"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const actionDirectory = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "zizmor",
);
const resolveScript = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "resolve-zizmor-config",
  "resolve-effective-config.sh",
);
const actionDoc = parseWorkflow(
  fs.readFileSync(path.join(actionDirectory, "action.yml"), "utf8"),
);
const { inputs } = actionDoc;
const version = String(inputs.version.default);
const installStep = actionDoc.runs.steps.find((s) => s.id === "install");
const sha256Arm64 = String(installStep?.env?.SHA256_ARM64 ?? "");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-standards-"));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const runnerTemp = path.join(root, "tmp");
fs.mkdirSync(runnerTemp);

const standardsCheckout = execFileSync(
  "bash",
  [
    path.join(
      repositoryRoot,
      ".github",
      "actions",
      "download-standards",
      "checkout.sh",
    ),
  ],
  {
    encoding: "utf8",
    env: { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_STEP_SUMMARY: "" },
    stdio: ["ignore", "pipe", "inherit"],
  },
).trim();

execFileSync(
  "bash",
  [
    path.join(
      repositoryRoot,
      ".github",
      "actions",
      "_shared",
      "install-release.sh",
    ),
  ],
  {
    env: {
      ...process.env,
      RUNNER_TEMP: runnerTemp,
      GITHUB_PATH: path.join(root, "github-path"),
      RUNNER_OS: "Linux",
      RUNNER_ARCH: process.arch === "arm64" ? "ARM64" : "X64",
      URL: `https://github.com/zizmorcore/zizmor/releases/download/v${version}/zizmor-x86_64-unknown-linux-gnu.tar.gz`,
      SHA256: inputs.sha256.default,
      URL_ARM64: `https://github.com/zizmorcore/zizmor/releases/download/v${version}/zizmor-aarch64-unknown-linux-gnu.tar.gz`,
      SHA256_ARM64: sha256Arm64,
      BIN: "zizmor",
      ARCHIVE_MEMBER: "zizmor",
    },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
const zizmor = path.join(runnerTemp, "ci-workflows", "bin", "zizmor");

function audit(name, ref) {
  const workspace = path.join(root, name);
  fs.mkdirSync(path.join(workspace, ".github", "workflows"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(workspace, ".github", "workflows", "planted.yml"),
    `name: Planted
on:
  push:
permissions: {}
jobs:
  planted:
    runs-on: ubuntu-24.04
    steps:
      - uses: foo/bar@${ref}
`,
  );
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["add", "-A"], { cwd: workspace });
  const output = path.join(root, `${name}-output`);
  fs.writeFileSync(output, "");
  const resolved = spawnSync("bash", [resolveScript], {
    cwd: workspace,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: output,
      CALLER_CONFIG: "",
      STANDARDS_CHECKOUT: standardsCheckout,
    },
  });
  assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);
  const config = fs.readFileSync(output, "utf8").match(/^config=(.*)$/mu)[1];
  const result = spawnSync("bash", [path.join(actionDirectory, "run.sh")], {
    cwd: workspace,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: runnerTemp,
      ZIZMOR: zizmor,
      VERSION: version,
      PATHS: ".github/workflows",
      FAIL_ON_SEVERITY: "high",
      CONFIG: config,
      ZIZMOR_TOKEN: "unused-offline",
      ZIZMOR_OFFLINE: "true",
    },
  });
  return { ...result, log: resolved.stdout + result.stdout + result.stderr };
}

test("under standards' config a planted third-party tag fails the lane", () => {
  const result = audit("tag", "v1");
  assert.equal(result.status, 1, result.log);
  assert.match(
    result.log,
    /zizmor config: \.github\/zizmor\.ya?ml from melodic-software\/standards at [0-9a-f]{40}/u,
  );
  assert.match(result.log, /title=zizmor unpinned-uses \(high\)/u);
});

test("under standards' config the same ref SHA-pinned passes", () => {
  const result = audit("hash", "0123456789abcdef0123456789abcdef01234567");
  assert.equal(result.status, 0, result.log);
});
