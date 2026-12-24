import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { unsealLanePayload } from "#automation-core/agent-execution";

import { executeCommandAsync } from "./cli.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const LEGACY_SEAL_ENV_NAME = ["SCAN", "SEAL", "PUBLIC", "KEY"].join("_");

function createDisclosureScanOutput() {
  return {
    proposals: [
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
    gaps: [],
  };
}

async function filterDisclosures(
  prefix: string,
  envFor: (publicPem: string) => Record<string, string | undefined>,
) {
  const tmpDir = makeTemporaryDirectory(prefix);
  writeFileSync(path.join(tmpDir, "automation.json"), JSON.stringify({ schemaVersion: 1 }));
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const sealedOutputFile = path.join(tmpDir, "sealed/disclosures-envelope.v1.json");
  const res = await withEnv(envFor(publicPem), () =>
    executeCommandAsync({
      command: "filter-architecture-disclosures",
      workspaceDir: tmpDir,
      payload: { scanOutput: createDisclosureScanOutput(), sealedOutputFile },
    }),
  );
  return { res, sealedOutputFile, privateKey };
}

test("filter-architecture-disclosures seals disclosures using canonical LANE_TRANSCRIPT_PUBLIC_KEY env var", async () => {
  const { res, sealedOutputFile, privateKey } = await filterDisclosures(
    "scan-seal-canonical-",
    (publicPem) => ({
      LANE_TRANSCRIPT_PUBLIC_KEY: publicPem,
      [LEGACY_SEAL_ENV_NAME]: undefined,
    }),
  );

  assert.equal(res.outputs["dropped-security-count"], "1");
  assert.equal(res.outputs["sealed-envelope-written"], "true");
  assert.equal(existsSync(sealedOutputFile), true);

  const envelope = JSON.parse(readFileSync(sealedOutputFile, "utf8"));
  const plaintext = JSON.parse(unsealLanePayload(envelope, privateKey).toString("utf8"));
  assert.equal(plaintext.disclosureCount, 1);
  assert.match(JSON.stringify(plaintext.disclosures), /CWE-345/);
});

test("filter-architecture-disclosures ignores removed legacy seal key env var when canonical key is unset", async () => {
  const { res, sealedOutputFile } = await filterDisclosures("scan-seal-legacy-", (publicPem) => ({
    LANE_TRANSCRIPT_PUBLIC_KEY: undefined,
    [LEGACY_SEAL_ENV_NAME]: publicPem,
  }));

  assert.equal(res.outputs["dropped-security-count"], "1");
  assert.equal(res.outputs["sealed-envelope-written"], "false");
  assert.equal(existsSync(sealedOutputFile), false);
});
