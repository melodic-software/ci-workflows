import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const disclosure = "Authentication bypass in OIDC verifier due to CWE-345 signature skip.";

test("an all-disclosure harness problem list publishes only a count and an empty array", async () => {
  const workspaceDir = makeTemporaryDirectory("scan-filter-");
  writeFileSync(path.join(workspaceDir, "automation.json"), JSON.stringify({ schemaVersion: 1 }));
  const result = await executeCommandAsync({
    command: "filter-architecture-disclosures",
    workspaceDir,
    payload: { scanOutput: { proposals: [], gaps: [], harness_problems: [disclosure] } },
  });
  assert.equal(result.outputs["harness-problems"], "1");
  assert.equal(result.outputs["harness-problems-json"], "[]");
  assert.doesNotMatch(JSON.stringify(result), /CWE-345|signature skip/u);
});

test("architecture scan leg strips disclosures before writing any summary or problem output", async () => {
  const result = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: makeTemporaryDirectory("scan-leg-"),
    stage: "architecture-scanning",
    payload: { harness_problems: [disclosure, "missing tool"] },
  });
  assert.doesNotMatch(JSON.stringify(result), /CWE-345|signature skip/u);
  assert.match(result.summaryMarkdown ?? "", /missing tool/u);
  assert.deepEqual(JSON.parse(result.outputs["harness-problems-json"] ?? ""), ["missing tool"]);
});

test("scan reporting checks the full prefixed summary and never rereads a credential-bearing workspace sink", async () => {
  const workspaceDir = makeTemporaryDirectory("scan-leg-private-");
  const sinkDir = path.join(workspaceDir, ".automation-context");
  mkdirSync(sinkDir, { recursive: true });
  writeFileSync(path.join(sinkDir, "harness-problems.jsonl"), "opaque-sink-value");
  const runResult = path.join(workspaceDir, "run-result.v1.json");
  writeFileSync(
    runResult,
    JSON.stringify({
      harnessProblems: [
        {
          category: "tool-error",
          tool: "Read",
          summary: `${"internal details".padEnd(292, "x")} CWE-345`,
        },
      ],
    }),
  );
  const result = await withEnv({ AUTOMATION_RUN_RESULT_FILE: runResult }, () =>
    executeCommandAsync({
      command: "report-harness-problems",
      workspaceDir,
      stage: "architecture-scanning",
      payload: { harness_problems: [] },
    }),
  );
  assert.equal(result.outputs["harness-problems"], "0");
  assert.equal(result.outputs["harness-problems-json"], "[]");
  assert.doesNotMatch(JSON.stringify(result), /opaque-sink-value|internal details/u);
});

for (const [name, summary] of [
  ["a CWE id", `${"internal details ".repeat(20)}CWE-89`],
  ["a term split by a hidden comment", `${"internal details ".repeat(20)}CWE<!-- x -->-89`],
  ["a term split by invisible characters", `${"internal details ".repeat(20)}sql\u200b\ninjection`],
] as const) {
  test(`an MCP-reported scan problem with ${name} after character 300 reaches no output`, async () => {
    const workspaceDir = makeTemporaryDirectory("scan-mcp-");
    const promptPath = path.join(workspaceDir, "prompt.md");
    writeFileSync(promptPath, "Scan.\n");
    const outputDir = path.join(workspaceDir, "out");
    const env = {
      ANTHROPIC_API_KEY: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: ["sk-ant-oat01", "test-scan-mcp-123456"].join("-"),
    };
    const adapter = await withEnv(env, () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir,
        stage: "architecture-scanning",
        runProcess: async (_command, args) => {
          const { mcpServers } = JSON.parse(
            readFileSync(args[args.indexOf("--mcp-config") + 1] ?? "", "utf8"),
          );
          const sink = mcpServers["harness-problems"].env.HARNESS_PROBLEMS_SINK_FILE;
          const entries = [
            { category: "tool-error", tool: "Read", summary },
            { category: "tool-error", tool: "Grep", summary: "missing tool" },
          ];
          writeFileSync(sink, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
          const structured_output = { proposals: [], gaps: [], harness_problems: [summary] };
          const event = { type: "result", subtype: "success", num_turns: 2, structured_output };
          return { exitCode: 0, stdout: JSON.stringify(event), stderr: "", timedOut: false };
        },
        payload: { providerId: "claude", promptPath, outputDir, workingDir: workspaceDir },
      }),
    );
    const runResultFile = path.join(outputDir, "run-result.v1.json");
    const report = await withEnv({ AUTOMATION_RUN_RESULT_FILE: runResultFile }, () =>
      executeCommandAsync({
        command: "report-harness-problems",
        workspaceDir,
        stage: "architecture-scanning",
        payloadFile: path.join(outputDir, "structured-output.json"),
      }),
    );
    for (const text of [
      readFileSync(runResultFile, "utf8"),
      readFileSync(path.join(outputDir, "otel.jsonl"), "utf8"),
      JSON.stringify(adapter),
      JSON.stringify(report),
    ]) {
      assert.doesNotMatch(text, /internal details/u);
    }
    for (const { outputs } of [adapter, report]) {
      assert.equal(outputs["harness-problems"], "1");
      assert.deepEqual(JSON.parse(outputs["harness-problems-json"] ?? ""), [
        "[tool-error/Grep] missing tool",
      ]);
    }
    assert.match(report.summaryMarkdown ?? "", /missing tool/u);
  });
}
