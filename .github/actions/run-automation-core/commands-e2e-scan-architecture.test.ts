import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { unsealLanePayload } from "#automation-core/agent-execution";

import { executeCommandAsync } from "./cli.ts";
import "#scripts/use-text-rules-fixture.cjs";

test("scan-architecture commands ingest optional telemetry hotspots, strip/seal security disclosures into X25519 envelope, and dedupe Tier 2 proposals", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "arch-scan-e2e-"));
  try {
    writeFileSync(
      path.join(tmpDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          scanArchitecture: {
            maxOpenIssues: 3,
            maxProposalsPerRun: 2,
            labels: ["architecture", "proposal"],
            telemetrySummaryEnabled: true,
          },
        },
      }),
    );

    const withoutTelemetry = await executeCommandAsync({
      command: "prepare-architecture-context",
      workspaceDir: tmpDir,
      payload: {
        partition: "core",
        repository: "melodic-software/ci-workflows",
        headSha: "1234567890abcdef1234567890abcdef12345678",
        contextOutputFile: path.join(tmpDir, "ctx-no-tel.json"),
      },
    });
    assert.equal(withoutTelemetry.outputs["telemetry-available"], "false");
    assert.equal(withoutTelemetry.outputs["hotspot-count"], "0");

    const telemetryFile = path.join(tmpDir, ".automation-context/telemetry-summary.v1.json");
    mkdirSync(path.dirname(telemetryFile), { recursive: true });
    writeFileSync(
      telemetryFile,
      JSON.stringify({
        schemaVersion: 1,
        stages: [{ stage: "code-review", failureRate: 0.3, failures: 6 }],
      }),
    );
    const withTelemetry = await executeCommandAsync({
      command: "prepare-architecture-context",
      workspaceDir: tmpDir,
      payload: {
        partition: "core",
        repository: "melodic-software/ci-workflows",
        headSha: "1234567890abcdef1234567890abcdef12345678",
        contextOutputFile: path.join(tmpDir, "ctx-tel.json"),
      },
    });
    assert.equal(withTelemetry.outputs["telemetry-available"], "true");
    assert.equal(withTelemetry.outputs["hotspot-count"], "1");

    const outDir = path.join(tmpDir, "arch-outputs");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "automation-structured-output-architecture-scanning-p01-primary-1.json"),
      JSON.stringify({
        proposals: [
          {
            title: "Stale attempt should be superseded by fallback",
            summary: "Should not appear.",
            rationale: "Old leg.",
            target_paths: ["src/old.ts"],
            evidence: ["src/old.ts:1"],
            acceptance_criteria: ["None."],
            category: "coupling",
            security_sensitive: false,
          },
        ],
        gaps: [],
      }),
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-architecture-scanning-p01-fallback-1.json"),
      JSON.stringify({
        proposals: [
          {
            title: "Split shallow config adapter <!-- automation-ignore -->",
            summary: "Coalesce parser steps behind one domain facade.",
            rationale: "Reduces ripple across workflow callers.",
            target_paths: ["src/config/adapter.ts"],
            evidence: ["src/config/adapter.ts:15"],
            acceptance_criteria: ["Keep existing callers green."],
            category: "shallow-module",
            security_sensitive: false,
          },
          {
            title: "Existing issue already tracked",
            summary: "Should be deduplicated.",
            rationale: "Duplicate.",
            target_paths: ["src/dup.ts"],
            evidence: ["src/dup.ts:4"],
            acceptance_criteria: ["Deduplicated."],
            category: "duplication",
            security_sensitive: false,
          },
          {
            title: "Authentication bypass in OIDC verifier",
            summary: "Attacker could forge claims due to CWE-345 signature skip.",
            rationale: "Critical security vulnerability.",
            target_paths: ["src/auth/oidc.ts"],
            evidence: ["src/auth/oidc.ts:91"],
            acceptance_criteria: ["Verify JWT signature strictly."],
            category: "reliability",
            security_sensitive: false,
          },
        ],
        gaps: [
          "Public gap: skipped generated vendor files",
          "Secret leak risk: plaintext API key written in debug log",
        ],
      }),
    );

    const { publicKey, privateKey } = generateKeyPairSync("x25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const sealedOutputFile = path.join(tmpDir, "sealed/disclosures-envelope.v1.json");

    const filteredRes = await executeCommandAsync({
      command: "filter-architecture-disclosures",
      workspaceDir: tmpDir,
      payload: {
        structuredOutputsDir: outDir,
        sealPublicKey: publicPem,
        sealedOutputFile,
        telemetryAvailable: true,
        headSha: "1234567890abcdef1234567890abcdef12345678",
        existingIssues: [
          { number: 99, state: "open", title: "[Architecture] Existing issue already tracked" },
        ],
      },
    });

    const report = JSON.parse(filteredRes.outputs["result-json"] ?? "");
    assert.equal(report.publicProposalsCount, 1);
    assert.equal(report.droppedSecurityCount, 2);
    assert.equal(filteredRes.outputs["sealed-envelope-written"], "true");
    assert.equal(existsSync(sealedOutputFile), true);

    const proposals = JSON.parse(filteredRes.outputs["proposals-json"] ?? "[]");
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.issueTitle, "Split shallow config adapter");
    assert.match(proposals[0]?.issueBody ?? "", /<!-- automation-scan-architecture -->/);
    assert.doesNotMatch(
      filteredRes.outputs["result-json"] ?? "",
      /OIDC verifier|CWE-345|plaintext API key/i,
    );

    const envelope = JSON.parse(readFileSync(sealedOutputFile, "utf8"));
    const plaintext = JSON.parse(unsealLanePayload(envelope, privateKey).toString("utf8"));
    assert.equal(plaintext.disclosureCount, 2);
    assert.match(JSON.stringify(plaintext.disclosures), /CWE-345/);
    assert.match(JSON.stringify(plaintext.disclosures), /plaintext API key/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
