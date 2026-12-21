"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const ACTION_DIR = path.join(__dirname, "..", "actions", "osv-scanner");
const INSTALL_SCRIPT = path.join(ACTION_DIR, "install.sh");
const SCAN_SCRIPT = path.join(ACTION_DIR, "scan.sh");

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function runInstall(overrides = {}) {
  const dir = makeTemporaryDirectory("osv-install-");
  const binDir = path.join(dir, "bin");
  const tempDir = path.join(dir, "tmp");
  const outputPath = path.join(dir, "output");
  const assetsDir = path.join(dir, "assets");
  fs.mkdirSync(binDir);
  fs.mkdirSync(tempDir);
  fs.mkdirSync(assetsDir);
  fs.writeFileSync(outputPath, "");

  const binaryBody =
    overrides.binaryBody ??
    "#!/usr/bin/env bash\necho 'osv-scanner version: 2.5.1'\n";
  const provenanceBody =
    overrides.provenanceBody ?? '{"predicateType":"slsa"}\n';
  const verifierBody =
    overrides.verifierBody ?? "#!/usr/bin/env bash\nexit 0\n";

  fs.writeFileSync(path.join(assetsDir, "osv-scanner_linux_amd64"), binaryBody);
  fs.writeFileSync(path.join(assetsDir, "osv-scanner_linux_arm64"), binaryBody);
  const provenanceAsset = "multiple.intoto.jsonl"; // spellchecker:disable-line
  fs.writeFileSync(path.join(assetsDir, provenanceAsset), provenanceBody);
  fs.writeFileSync(
    path.join(assetsDir, "slsa-verifier-linux-amd64"),
    verifierBody,
  );
  fs.writeFileSync(
    path.join(assetsDir, "slsa-verifier-linux-arm64"),
    verifierBody,
  );

  fs.writeFileSync(
    path.join(binDir, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
out=""
url=""
while (($# > 0)); do
  case "$1" in
    --output) out="$2"; shift 2 ;;
    --*) shift; if [[ $# -gt 0 && "$1" != --* && "$1" != http* ]]; then shift; fi ;;
    *) url="$1"; shift ;;
  esac
done
asset="\${url##*/}"
cp "${assetsDir}/$asset" "$out"
`,
    { mode: 0o755 },
  );

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_TEMP: tempDir,
    GITHUB_OUTPUT: outputPath,
    OSV_VERSION: "2.5.1",
    OSV_ASSET: "osv-scanner_linux_amd64",
    OSV_SHA256: sha256(binaryBody),
    OSV_PROVENANCE_SHA256: sha256(provenanceBody),
    SLSA_VERIFIER_VERSION: "2.7.1",
    SLSA_VERIFIER_SHA256: sha256(verifierBody),
    ...(overrides.env ?? {}),
  };

  const result = spawnSync("bash", [INSTALL_SCRIPT], {
    encoding: "utf8",
    env,
  });
  return {
    ...result,
    log: `${result.stdout}${result.stderr}`,
    output: fs.readFileSync(outputPath, "utf8"),
  };
}

function runScan(overrides = {}) {
  const dir = makeTemporaryDirectory("osv-scan-");
  const argsFile = path.join(dir, "args.txt");
  const outputPath = path.join(dir, "output");
  const fakeBin = path.join(dir, "osv-scanner");
  fs.writeFileSync(outputPath, "");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" >"${argsFile}"
exit "${overrides.exitCode ?? 0}"
`,
    { mode: 0o755 },
  );

  const result = spawnSync("bash", [SCAN_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: outputPath,
      ALLOW_NO_LOCKFILES: "false",
      OSV_BINARY: fakeBin,
      OSV_RESULTS: path.join(dir, "results.sarif"),
      SCAN_ARGS: "-r\n./",
      ...(overrides.env ?? {}),
    },
  });
  return {
    ...result,
    log: `${result.stdout}${result.stderr}`,
    output: fs.readFileSync(outputPath, "utf8"),
    args: fs.existsSync(argsFile)
      ? fs.readFileSync(argsFile, "utf8").trim().split("\n")
      : [],
  };
}

test("install.sh rejects unsupported runners and malformed SHA-256 pins", () => {
  const wrongOs = runInstall({ env: { RUNNER_OS: "Windows" } });
  assert.equal(wrongOs.status, 2);
  assert.match(wrongOs.log, /requires a Linux X64 or ARM64 runner/u);

  const wrongArch = runInstall({ env: { RUNNER_ARCH: "ARM" } });
  assert.equal(wrongArch.status, 2);
  assert.match(wrongArch.log, /requires a Linux X64 or ARM64 runner/u);

  const badSha = runInstall({ env: { OSV_SHA256: "NOT_HEX" } });
  assert.equal(badSha.status, 2);
  assert.match(badSha.log, /lowercase SHA-256 values/u);
});

test("install.sh verifies Linux ARM64 assets and SLSA verifier pins", () => {
  const binaryBody = "#!/usr/bin/env bash\necho 'osv-scanner version: 2.5.1'\n";
  const provenanceBody = '{"predicateType":"slsa"}\n';
  const verifierBody = "#!/usr/bin/env bash\nexit 0\n";
  const arm64 = runInstall({
    binaryBody,
    provenanceBody,
    verifierBody,
    env: {
      RUNNER_ARCH: "ARM64",
      OSV_VERSION: "",
      OSV_ASSET: "",
      OSV_SHA256: "",
      OSV_PROVENANCE_SHA256: "",
      SLSA_VERIFIER_VERSION: "",
      SLSA_VERIFIER_SHA256: "",
      OPTIONS_JSON: JSON.stringify({
        "osv-version": "2.5.1",
        "osv-asset": "osv-scanner_linux_amd64",
        "osv-sha256": "0".repeat(64),
        "osv-arm64-asset": "osv-scanner_linux_arm64",
        "osv-arm64-sha256": sha256(binaryBody),
        "osv-provenance-sha256": sha256(provenanceBody),
        "slsa-verifier-version": "2.7.1",
        "slsa-verifier-sha256": "1".repeat(64),
        "slsa-verifier-arm64-sha256": sha256(verifierBody),
      }),
    },
  });
  assert.equal(arm64.status, 0, arm64.log);
  assert.match(arm64.output, /^binary=.+\/osv-scanner_linux_arm64$/mu);
});

test("install.sh verifies checksums, provenance, and binary version before emitting outputs", () => {
  const ok = runInstall();
  assert.equal(ok.status, 0, ok.log);
  assert.match(ok.output, /^binary=.+\/osv-scanner_linux_amd64$/mu);
  assert.match(ok.output, /^results=.+\/results\.sarif$/mu);

  const wrongVersion = runInstall({
    binaryBody: "#!/usr/bin/env bash\necho 'osv-scanner version: 9.9.9'\n",
  });
  assert.equal(wrongVersion.status, 2);
  assert.match(wrongVersion.log, /Expected OSV-Scanner 2\.5\.1/u);

  const binaryBody = "#!/usr/bin/env bash\necho 'osv-scanner version: 2.5.1'\n";
  const provenanceBody = '{"predicateType":"slsa"}\n';
  const verifierBody = "#!/usr/bin/env bash\nexit 0\n";
  const fromOptions = runInstall({
    binaryBody,
    provenanceBody,
    verifierBody,
    env: {
      OSV_VERSION: "",
      OSV_ASSET: "",
      OSV_SHA256: "",
      OSV_PROVENANCE_SHA256: "",
      SLSA_VERIFIER_VERSION: "",
      SLSA_VERIFIER_SHA256: "",
      OPTIONS_JSON: JSON.stringify({
        "osv-version": "2.5.1",
        "osv-asset": "osv-scanner_linux_amd64",
        "osv-sha256": sha256(binaryBody),
        "osv-provenance-sha256": sha256(provenanceBody),
        "slsa-verifier-version": "2.7.1",
        "slsa-verifier-sha256": sha256(verifierBody),
      }),
    },
  });
  assert.equal(fromOptions.status, 0, fromOptions.log);
  assert.match(fromOptions.output, /^binary=.+\/osv-scanner_linux_amd64$/mu);

  const badOptions = runInstall({ env: { OPTIONS_JSON: "{bad" } });
  assert.equal(badOptions.status, 2);
  assert.match(badOptions.log, /options-json must be a JSON object/u);
});

test("scan.sh enforces workflow-owned output flags and forwards allow-no-lockfiles", () => {
  const blocked = runScan({ env: { SCAN_ARGS: "-r\n--format=json\n./" } });
  assert.equal(blocked.status, 2);
  assert.match(
    blocked.log,
    /cannot override the workflow-owned output contract/u,
  );

  const empty = runScan({ env: { SCAN_ARGS: "\n\n" } });
  assert.equal(empty.status, 2);
  assert.match(empty.log, /must contain at least one argument/u);

  const allowed = runScan({
    exitCode: 1,
    env: { ALLOW_NO_LOCKFILES: "true", SCAN_ARGS: "-r\n./src" },
  });
  assert.equal(allowed.status, 0, allowed.log);
  assert.equal(allowed.output.trim(), "exit-code=1");
  assert.deepEqual(allowed.args.slice(0, 4), [
    "scan",
    "source",
    "--format=sarif",
    allowed.args[3],
  ]);
  assert.equal(allowed.args[4], "--allow-no-lockfiles");
  assert.deepEqual(allowed.args.slice(5), ["-r", "./src"]);
});
