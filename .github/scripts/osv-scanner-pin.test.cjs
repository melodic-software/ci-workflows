"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repositoryRoot = path.join(__dirname, "..", "..");
const pin = JSON.parse(
  fs.readFileSync(path.join(repositoryRoot, ".github", "osv-scanner-pin.json"), "utf8"),
);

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
