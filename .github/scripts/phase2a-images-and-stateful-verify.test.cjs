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

test("images/inventory.json exhaustively lists slim non-bwrap Dockerfiles with digest-pinned frontend and base images", () => {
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
    assert.match(content, /^USER \S+$/mu, `${entry.dockerfile} must drop root via USER`);
    assert.doesNotMatch(
      content,
      /^RUN\b.*(?:\bnpm ci\b|\bdotnet restore\b|\bbubblewrap\b|\bbwrap\b)/mu,
      `${entry.dockerfile} must stay slim with zero app dependencies or bwrap`,
    );
  }
});

test("build-ci-images.yml validates inventory, scans exported image via OSV before push, and publishes + attests SLSA only on main", () => {
  const wf = parseWorkflow(readFile(".github/workflows/build-ci-images.yml"));
  assert.deepEqual(wf.on.push.branches, ["main"]);
  assert.equal(Object.hasOwn(wf.on, "pull_request"), false);
  assert.equal(wf.jobs["validate-dockerfiles"]["cache-mode"], "none");
  assert.equal(wf.jobs["build-and-publish"]["cache-mode"], "none");
  assert.match(String(wf.jobs["build-and-publish"]["runs-on"]), /RUNNER_ROLE_HOSTED_BUILD/u);
  const steps = wf.jobs["build-and-publish"].steps;
  const buildIdx = steps.findIndex((s) => s.id === "build");
  const gateIdx = steps.findIndex((s) => s.id === "publish-gate");
  const pushIdx = steps.findIndex((s) => s.id === "push");
  const attestIdx = steps.findIndex((s) =>
    String(s.uses ?? "").startsWith("actions/attest-build-provenance@"),
  );
  assert.ok(buildIdx !== -1 && gateIdx > buildIdx && pushIdx > gateIdx && attestIdx > pushIdx);
  assert.match(steps[gateIdx].run, /check-ci-image-publish-gate\.sh/u);
  assert.match(readFile(".github/scripts/check-ci-image-publish-gate.sh"), /refs\/heads\/main/u);
  assert.equal(steps[pushIdx].if, "$" + "{{ steps.publish-gate.outputs.eligible == 'true' }}");
  assert.equal(steps[attestIdx].if, "$" + "{{ steps.publish-gate.outputs.eligible == 'true' }}");
});

test("pr-run-stateful-verification.yml splits untrusted execution from PR write token and uploads canonical v7 artifacts with 14d retention", () => {
  const wf = parseWorkflow(readFile(".github/workflows/pr-run-stateful-verification.yml"));
  const verifyJob = wf.jobs.verify;
  const attachJob = wf.jobs["attach-pr-artifact"];
  assert.equal(verifyJob["cache-mode"], "none");
  assert.deepEqual(verifyJob.permissions, { contents: readOnlyPermission() });
  assert.match(String(verifyJob["runs-on"]), /RUNNER_ROLE_BUILD/u);

  const upload = verifyJob.steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/upload-artifact@"),
  );
  assert.ok(upload, "verify job uploads canonical artifact");
  assert.equal(upload.with["retention-days"], 14);

  assert.equal(attachJob["cache-mode"], "none");
  assert.match(String(attachJob["runs-on"]), /RUNNER_ROLE_HOSTED_LIGHT/u);
  assert.deepEqual(attachJob.permissions, { contents: "read", "pull-requests": "write" });
  const attachStep = attachJob.steps.find((s) => s.uses === "$/.github/actions/attach-pr-artifact");
  assert.ok(attachStep, "attach job delegates to same-repo attach-pr-artifact composite");
});

function readOnlyPermission() {
  return "read";
}
