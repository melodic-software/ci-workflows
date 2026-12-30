"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const OSV_CHECK_SCRIPT = path.join(REPO_ROOT, ".github/scripts/check-osv-image-report.mjs");
const DOCKERFILE_PINS_SCRIPT = path.join(REPO_ROOT, ".github/scripts/check-dockerfile-pins.mjs");
const SAMPLE_DIGEST = "a".repeat(64);

function readFile(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function runOsvCheck(report) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "osv-check-"));
  try {
    const file = path.join(dir, "report.json");
    fs.writeFileSync(file, JSON.stringify(report), "utf8");
    return Number(execFileSync("node", [OSV_CHECK_SCRIPT, file], { encoding: "utf8" }).trim());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runDockerfilePins(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockerfile-pins-"));
  try {
    const file = path.join(dir, "Dockerfile");
    fs.writeFileSync(file, content, "utf8");
    try {
      execFileSync("node", [DOCKERFILE_PINS_SCRIPT, file], { encoding: "utf8", stdio: "pipe" });
      return { ok: true, stderr: "" };
    } catch (err) {
      return { ok: false, stderr: String(err.stderr ?? "") };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("images/inventory.json exhaustively lists slim non-bwrap Dockerfiles with numeric UIDs and digest-pinned base images", () => {
  const inventory = JSON.parse(readFile("images/inventory.json"));
  assert.equal(inventory.schemaVersion, 1);
  assert.match(inventory.frontend, /@sha256:[0-9a-f]{64}$/u);
  const declared = inventory.images
    .map((entry) => entry.dockerfile)
    .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(declared, ["images/ci-playwright/Dockerfile"]);

  for (const entry of inventory.images) {
    const content = readFile(entry.dockerfile);
    const lines = content.trim().split(/\r?\n/u);
    assert.equal(lines[0], `# syntax=${inventory.frontend}`, entry.dockerfile);
    const pinResult = runDockerfilePins(content);
    assert.equal(pinResult.ok, true, `${entry.dockerfile}: ${pinResult.stderr}`);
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

test("check-dockerfile-pins.mjs validates every FROM and external COPY --from across multi-stage Dockerfiles", () => {
  const validMultiStage = [
    `FROM --platform=linux/amd64 ubuntu:24.04@sha256:${SAMPLE_DIGEST} AS builder`,
    `from builder as runner`,
    `COPY --from=builder /app /app`,
    `COPY --from=0 /etc/hosts /tmp/hosts`,
    `COPY --from=ghcr.io/example/tool:1@sha256:${SAMPLE_DIGEST} /bin/tool /usr/local/bin/tool`,
    `FROM scratch`,
  ].join("\n");
  assert.equal(runDockerfilePins(validMultiStage).ok, true);

  const unpinnedSecondStage = [
    `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST} AS builder`,
    `FROM alpine:3.20`,
  ].join("\n");
  const res1 = runDockerfilePins(unpinnedSecondStage);
  assert.equal(res1.ok, false);
  assert.match(res1.stderr, /alpine:3\.20/u);

  const unpinnedCopyFrom = [
    `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST} AS builder`,
    `COPY --from=golang:1.24 /usr/local/go /usr/local/go`,
  ].join("\n");
  const res2 = runDockerfilePins(unpinnedCopyFrom);
  assert.equal(res2.ok, false);
  assert.match(res2.stderr, /golang:1\.24/u);

  const unpinnedRunMount = [
    `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST}`,
    `RUN --mount=type=bind,from=alpine:latest,source=/etc,target=/mnt/etc true`,
  ].join("\n");
  const res3 = runDockerfilePins(unpinnedRunMount);
  assert.equal(res3.ok, false);
  assert.match(res3.stderr, /alpine:latest/u);

  const commentInContinuation = [
    `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST}`,
    `COPY \\`,
    `# comment inside continuation`,
    `--from=alpine:3.20 /a /b`,
  ].join("\n");
  const res4 = runDockerfilePins(commentInContinuation);
  assert.equal(res4.ok, false);
  assert.match(res4.stderr, /alpine:3\.20/u);

  const escapeDirective = `# escape=\`\nFROM ubuntu:24.04@sha256:${SAMPLE_DIGEST}\n`;
  assert.equal(runDockerfilePins(escapeDirective).ok, false);

  const onbuildInst = `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST}\nONBUILD COPY . /app\n`;
  assert.equal(runDockerfilePins(onbuildInst).ok, false);

  const heredocInst = `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST}\nRUN <<EOF\nFROM scratch AS fake\nEOF\n`;
  assert.equal(runDockerfilePins(heredocInst).ok, false);

  const quotedMount = `FROM ubuntu:24.04@sha256:${SAMPLE_DIGEST}\nRUN --mount=type=bind,"from=alpine:latest",source=/a,target=/b true\n`;
  assert.equal(runDockerfilePins(quotedMount).ok, false);
});

test("check-osv-image-report.mjs blocks fixable OS advisories via groups.max_severity, distro words, or unknown severity and ignores non-matching releases", () => {
  const vectorOnlyUbuntuHigh = {
    results: [
      {
        packages: [
          {
            package: { name: "openssl", ecosystem: "Ubuntu:24.04" },
            vulnerabilities: [
              {
                id: "UBUNTU-CVE-2026-0001",
                severity: [
                  { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" },
                ],
                affected: [
                  {
                    package: { name: "openssl", ecosystem: "Ubuntu:24.04" },
                    ranges: [{ events: [{ introduced: "0" }, { fixed: "3.0.13-0ubuntu3.2" }] }],
                  },
                ],
              },
            ],
            groups: [{ ids: ["UBUNTU-CVE-2026-0001"], max_severity: "9.8" }],
          },
        ],
      },
    ],
  };
  assert.equal(runOsvCheck(vectorOnlyUbuntuHigh), 1);

  const distroWordHigh = {
    results: [
      {
        packages: [
          {
            package: { name: "curl", ecosystem: "Ubuntu:24.04:LTS" },
            vulnerabilities: [
              {
                id: "UBUNTU-CVE-2026-0002",
                severity: [{ type: "Ubuntu", score: "high" }],
                affected: [
                  {
                    package: { name: "curl", ecosystem: "Ubuntu:24.04:LTS" },
                    ranges: [{ events: [{ introduced: "0" }, { fixed: "8.5.0-2ubuntu10.2" }] }],
                  },
                ],
              },
            ],
            groups: [{ ids: ["UBUNTU-CVE-2026-0002"], max_severity: "" }],
          },
        ],
      },
    ],
  };
  assert.equal(runOsvCheck(distroWordHigh), 1);

  const unknownSeverityFailClosed = {
    results: [
      {
        packages: [
          {
            package: { name: "zlib1g", ecosystem: "Debian:12" },
            vulnerabilities: [
              {
                id: "DEBIAN-CVE-2026-0003",
                severity: [
                  { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N" },
                ],
                affected: [
                  {
                    package: { name: "zlib1g", ecosystem: "Debian:12" },
                    ranges: [{ events: [{ introduced: "0" }, { fixed: "1.2.13-2" }] }],
                  },
                ],
              },
            ],
            groups: [{ ids: ["DEBIAN-CVE-2026-0003"], max_severity: "" }],
          },
        ],
      },
    ],
  };
  assert.equal(runOsvCheck(unknownSeverityFailClosed), 1);

  const numericLowDistroHigh = {
    results: [
      {
        packages: [
          {
            package: { name: "curl", ecosystem: "Ubuntu:24.04" },
            vulnerabilities: [
              {
                id: "UBUNTU-CVE-2026-0099",
                severity: [{ type: "Ubuntu", score: "high" }],
                affected: [
                  {
                    package: { name: "curl", ecosystem: "Ubuntu:24.04:LTS" },
                    ranges: [{ events: [{ introduced: "0" }, { fixed: "8.5.0-2ubuntu10.9" }] }],
                  },
                ],
              },
            ],
            groups: [{ ids: ["UBUNTU-CVE-2026-0099"], max_severity: "5.3" }],
          },
        ],
      },
    ],
  };
  assert.equal(runOsvCheck(numericLowDistroHigh), 1);

  const nonBlockingAndWrongRelease = {
    results: [
      {
        packages: [
          {
            package: { name: "openssl", ecosystem: "Ubuntu:24.04" },
            vulnerabilities: [
              {
                id: "UBUNTU-CVE-2026-0004",
                affected: [
                  {
                    package: { name: "openssl", ecosystem: "Ubuntu:22.04:LTS" },
                    ranges: [{ events: [{ introduced: "0" }, { fixed: "3.0.2-0ubuntu1.16" }] }],
                  },
                ],
              },
              {
                id: "UBUNTU-CVE-2026-0005",
                affected: [
                  {
                    package: { name: "openssl", ecosystem: "Ubuntu:24.04" },
                    ranges: [{ events: [{ introduced: "0" }] }],
                  },
                ],
              },
              {
                id: "UBUNTU-CVE-2026-0006",
                affected: [
                  {
                    package: { name: "openssl", ecosystem: "Ubuntu:24.04" },
                    ranges: [{ events: [{ introduced: "0" }, { fixed: "3.0.13-0ubuntu3.3" }] }],
                  },
                ],
              },
            ],
            groups: [
              { ids: ["UBUNTU-CVE-2026-0004"], max_severity: "9.8" },
              { ids: ["UBUNTU-CVE-2026-0005"], max_severity: "9.1" },
              { ids: ["UBUNTU-CVE-2026-0006"], max_severity: "5.3" },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(runOsvCheck(nonBlockingAndWrongRelease), 0);
});

test("release-publish-image.yml builds and OSV-gates in a read-only job and publishes + attests SLSA only in a main-only job", () => {
  const wf = parseWorkflow(readFile(".github/workflows/release-publish-image.yml"));
  assert.deepEqual(wf.on.push.branches, ["main"]);
  assert.ok(wf.on.pull_request.paths.includes("images/**"));
  assert.match(
    String(wf.concurrency.group),
    /github\.workflow.*github\.event\.pull_request\.number \|\| github\.run_id/u,
  );
  assert.equal(wf.concurrency["cancel-in-progress"], true);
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
  assert.match(
    readFile(".github/scripts/build-and-scan-ci-image.sh"),
    /check-osv-image-report\.mjs/u,
  );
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

  const downloadStep = attachJob.steps.find((s) => s.id === "download");
  const renderStep = attachJob.steps.find((s) => s.id === "render");
  const publishStep = attachJob.steps.find(
    (s) => s.uses === "$/.github/actions/publish-github-artifact",
  );
  assert.ok(downloadStep && renderStep && publishStep);
  assert.equal(downloadStep["continue-on-error"], true);
  assert.equal(renderStep["continue-on-error"], true);
  assert.equal(publishStep["continue-on-error"], true);
  assert.match(String(renderStep.if), /steps\.download\.outcome == 'success'/u);
  assert.match(String(publishStep.if), /steps\.render\.outcome == 'success'/u);
  assert.doesNotMatch(String(publishStep.if), /!cancelled\(\)/u);
  assert.match(String(renderStep.with["summary-out"]), /runner\.temp.*\/pr-artifact-summary\.md$/u);
  assert.doesNotMatch(String(renderStep.with["summary-out"]), /\/pr-evidence\//u);
  assert.match(String(publishStep.with["body-file"]), /runner\.temp.*\/pr-artifact-summary\.md$/u);
  assert.doesNotMatch(String(publishStep.with["body-file"]), /\/pr-evidence\//u);
  assert.equal(publishStep.with.kind, "pr");
});

test("pr-verify-stateful.yml sets up the pinned Node before the repository command on every runner", () => {
  const { steps } = parseWorkflow(readFile(".github/workflows/pr-verify-stateful.yml")).jobs.verify;
  const command = steps.findIndex((s) => s.id === "verify");
  assert.ok(command > 0, "verify job runs the repository command after other steps");
  for (const environment of ["github-hosted", "self-hosted"]) {
    const setup = steps
      .slice(0, command)
      .find(
        (s) =>
          s.uses === "$/.github/actions/setup-pinned-node" &&
          (s.if === undefined || evaluate(s.if, { runner: { environment } })),
      );
    assert.ok(setup, `no step sets up Node before the command on a ${environment} runner`);
    assert.equal(setup.with?.["node-version"], undefined);
    assert.equal(setup.with?.["node-version-file"], undefined);
  }
});
