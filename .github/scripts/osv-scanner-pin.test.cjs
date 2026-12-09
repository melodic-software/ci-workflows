"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repositoryRoot = path.join(__dirname, "..", "..");
const pin = JSON.parse(
  fs.readFileSync(
    path.join(repositoryRoot, ".github", "osv-scanner-pin.json"),
    "utf8",
  ),
);
const workflow = fs.readFileSync(
  path.join(repositoryRoot, ".github", "workflows", "pr-scan-dependencies.yml"),
  "utf8",
);
const actionDir = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "osv-scanner",
);
const actionMetadata = fs.readFileSync(
  path.join(actionDir, "action.yml"),
  "utf8",
);
const installScript = fs.readFileSync(
  path.join(actionDir, "install.sh"),
  "utf8",
);
const scanScript = fs.readFileSync(path.join(actionDir, "scan.sh"), "utf8");
const validateScript = fs.readFileSync(
  path.join(actionDir, "validate.sh"),
  "utf8",
);
const combinedSurface = [
  workflow,
  actionMetadata,
  installScript,
  scanScript,
  validateScript,
].join("\n");

test("OSV pin is a complete native release and provenance contract", () => {
  assert.equal(pin.schemaVersion, 2);
  assert.equal(pin.component, "google/osv-scanner");
  assert.match(pin.version, /^\d+\.\d+\.\d+$/u);
  assert.equal(pin.releaseUrl, `${pin.sourceUrl}/releases/tag/v${pin.version}`);
  assert.deepEqual(pin.binary, {
    asset: "osv-scanner_linux_amd64",
    platform: "linux/amd64",
    sha256: pin.binary.sha256,
  });
  assert.match(pin.binary.sha256, /^[0-9a-f]{64}$/u);
  assert.equal(pin.provenance.asset, "multiple.intoto.jsonl");
  assert.match(pin.provenance.sha256, /^[0-9a-f]{64}$/u);
  assert.equal(pin.provenance.sourceUri, "github.com/google/osv-scanner");
  assert.equal(pin.provenance.sourceTag, `v${pin.version}`);
  assert.equal(pin.verifier.repository, "slsa-framework/slsa-verifier");
  assert.match(pin.verifier.sha256, /^[0-9a-f]{64}$/u);
});

test("workflow runs the native binary on a caller-selected runner and verifies SLSA", () => {
  assert.match(workflow, /runner:\n\s+description: Runner label selected/u);
  assert.match(workflow, /runner:\n[\s\S]*?required: true/u);
  assert.doesNotMatch(workflow, /runner:\n[\s\S]*?default: ubuntu-24\.04/u);
  assert.match(workflow, /runs-on: \$\{\{ inputs\.runner \}\}/u);
  assert.match(workflow, new RegExp(`OSV_VERSION: ${pin.version}`, "u"));
  assert.match(workflow, new RegExp(`OSV_ASSET: ${pin.binary.asset}`, "u"));
  assert.match(workflow, new RegExp(`OSV_SHA256: ${pin.binary.sha256}`, "u"));
  assert.match(
    workflow,
    new RegExp(`OSV_PROVENANCE_SHA256: ${pin.provenance.sha256}`, "u"),
  );
  assert.match(
    workflow,
    new RegExp(`SLSA_VERIFIER_VERSION: ${pin.verifier.version}`, "u"),
  );
  assert.match(
    workflow,
    new RegExp(`SLSA_VERIFIER_SHA256: ${pin.verifier.sha256}`, "u"),
  );
  assert.match(workflow, /uses: \$\/\.github\/actions\/osv-scanner/u);
  assert.match(installScript, /verify-artifact "\$binary"/u);
  assert.match(installScript, /--source-uri github\.com\/google\/osv-scanner/u);
  assert.match(installScript, /--source-tag "v\$OSV_VERSION"/u);
  assert.match(scanScript, /"\$OSV_BINARY" scan source/u);
  assert.match(scanScript, /--format=sarif/u);
  assert.doesNotMatch(
    combinedSurface,
    /\bdocker\s+(?:run|pull|image|buildx)\b/iu,
  );
  assert.doesNotMatch(combinedSurface, /actions\/upload-artifact/u);
  assert.doesNotMatch(combinedSurface, /continue-on-error/u);
});

test("OSV result handling fails closed", () => {
  assert.match(
    validateScript,
    /operationally \(exit \$SCAN_EXIT\); results are not trusted/u,
  );
  assert.match(
    validateScript,
    /exit \$SCAN_EXIT disagrees with SARIF finding count/u,
  );
  assert.doesNotMatch(combinedSurface, /retention-days|Upload SARIF artifact/u);
});
