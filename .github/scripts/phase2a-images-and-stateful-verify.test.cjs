"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readFile(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

test("images/inventory.json exhaustively lists slim non-bwrap Dockerfiles with numeric UIDs and digest-pinned base images", () => {
  const inventory = JSON.parse(readFile("images/inventory.json"));
  assert.equal(inventory.schemaVersion, 1);
  assert.match(inventory.frontend, /@sha256:[0-9a-f]{64}$/u);
  const declared = inventory.images
    .map((entry) => entry.dockerfile)
    .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(declared, ["images/ci-dotnet/Dockerfile", "images/ci-playwright/Dockerfile"]);

  for (const entry of inventory.images) {
    const content = readFile(entry.dockerfile);
    const lines = content.trim().split(/\r?\n/u);
    assert.equal(lines[0], `# syntax=${inventory.frontend}`, entry.dockerfile);
    assert.match(
      content,
      /^FROM [^\s]+@sha256:[0-9a-f]{64}$/mu,
      `${entry.dockerfile} must pin base image by @sha256 digest`,
    );
    assert.match(
      content,
      /^USER \d+:\d+$/mu,
      `${entry.dockerfile} must drop root with numeric UID:GID (Hadolint DL3066)`,
    );
    assert.doesNotMatch(
      content,
      /^RUN\b.*(?:\bnpm ci\b|\bdotnet restore\b|\bbubblewrap\b|\bbwrap\b)/mu,
      `${entry.dockerfile} must stay slim with zero app dependencies or bwrap`,
    );
  }
});

test("release-publish-image.yml builds and OSV-gates in a read-only job and publishes + attests SLSA only in a main-only job", () => {
  const wf = parseWorkflow(readFile(".github/workflows/release-publish-image.yml"));
  assert.deepEqual(wf.on.push.branches, ["main"]);
  assert.ok(wf.on.pull_request.paths.includes("images/**"));
  assert.equal(wf.jobs["validate-dockerfiles"]["cache-mode"], "none");
  assert.equal(wf.jobs["build-and-scan"]["cache-mode"], "none");
  assert.deepEqual(wf.jobs["build-and-scan"].permissions, { contents: "read" });
  assert.match(String(wf.jobs["build-and-scan"]["runs-on"]), /RUNNER_ROLE_HOSTED_BUILD/u);

  const publishJob = wf.jobs["publish-and-attest"];
  assert.equal(publishJob["cache-mode"], "none");
  assert.match(String(publishJob.if), /github\.ref == 'refs\/heads\/main'/u);
  assert.deepEqual(publishJob.permissions, {
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write",
  });
  const attest = publishJob.steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/attest-build-provenance@"),
  );
  assert.ok(attest, "publish job signs SLSA provenance");
  assert.match(readFile(".github/scripts/build-and-scan-ci-image.sh"), /fixable_high/u);
});

test("pr-verify-stateful.yml splits untrusted execution from PR write token and delegates to publish-github-artifact", () => {
  const wf = parseWorkflow(readFile(".github/workflows/pr-verify-stateful.yml"));
  const verifyJob = wf.jobs.verify;
  const attachJob = wf.jobs["publish-pr-artifact"];
  assert.equal(verifyJob["cache-mode"], "none");
  assert.deepEqual(verifyJob.permissions, { contents: "read" });
  assert.match(String(verifyJob["runs-on"]), /RUNNER_ROLE_BUILD/u);

  const upload = verifyJob.steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/upload-artifact@"),
  );
  assert.ok(upload, "verify job uploads canonical artifact");
  assert.equal(upload.with["retention-days"], 14);

  assert.equal(attachJob["cache-mode"], "none");
  assert.match(String(attachJob["runs-on"]), /RUNNER_ROLE_HOSTED_LIGHT/u);
  assert.deepEqual(attachJob.permissions, { contents: "read", "pull-requests": "write" });
  assert.match(String(attachJob.if), /always\(\)/u);
  assert.match(readFile(".github/scripts/build-and-scan-ci-image.sh"), /docker save --output/u);
  assert.match(
    String(attachJob.if),
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
  );
  assert.doesNotMatch(String(attachJob.if), /attach-eligible/u);
  const publishStep = attachJob.steps.find(
    (s) => s.uses === "$/.github/actions/publish-github-artifact",
  );
  assert.ok(publishStep, "publish job delegates to publish-github-artifact");
  assert.equal(publishStep.with.kind, "pr");
});
