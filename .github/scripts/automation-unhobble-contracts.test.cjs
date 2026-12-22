"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const zlib = require("node:zlib");

const REPO_ROOT = path.resolve(__dirname, "../..");

function buildStoredZip(filename, content) {
  const nameBuf = Buffer.from(filename, "utf8");
  const dataBuf = zlib.deflateRawSync(Buffer.from(content, "utf8"));
  const uncompressedSize = Buffer.byteLength(content, "utf8");
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(uncompressedSize, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(dataBuf.length, 20);
  cdHeader.writeUInt32LE(uncompressedSize, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const cdOffset = localHeader.length + dataBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, dataBuf, cdHeader, eocd]);
}

test("collectTelemetryRuns extracts harnessProblems from automation-otel-* lifecycle zip artifacts", async () => {
  const mod = await import(
    pathToFileURL(
      path.join(REPO_ROOT, ".github/scripts/automation-telemetry-ops.mjs"),
    ).href
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-otel-zip-"));
  try {
    const payloadFile = path.join(tmpDir, "payload.json");
    const lifecycleLine = JSON.stringify({
      schemaVersion: 1,
      eventType: "stage.failed",
      timestamp: "2026-12-22T12:00:00Z",
      stage: "work-implementation",
      status: "failed",
      runRef: {
        id: "777",
        url: "https://github.com/org/repo/actions/runs/777",
        runner: "Linux",
        attempt: 1,
      },
      dispatchMetadata: {
        capability: "work-implementation",
        outcome: "failure",
        failureClass: "max-turns",
        stopReason: "max-turns",
        harnessProblemsCount: 2,
        harnessProblems: ["tool blocked", "missing file"],
      },
    });
    const zipBuf = buildStoredZip(
      "lifecycle-event.v1.jsonl",
      `${lifecycleLine}\n`,
    );
    const github = {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: { workflow_runs: [] },
          }),
          listArtifactsForRepo: async () => ({
            data: {
              artifacts: [
                {
                  id: 501,
                  name: "automation-otel-work-implementation-p01-primary-1",
                  expired: false,
                  created_at: "2026-12-22T12:00:00Z",
                },
              ],
            },
          }),
          downloadArtifact: async () => ({ data: zipBuf }),
        },
      },
    };
    await mod.collectTelemetryRuns({
      github,
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      core: { info() {}, setOutput() {} },
      env: {
        LOOKBACK_DAYS: "14",
        PAYLOAD_FILE: payloadFile,
        RUN_ID: "900",
        RUN_ATTEMPT: "1",
        HAS_READ_TOKEN: "true",
      },
      now: () => Date.parse("2026-12-22T18:00:00Z"),
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.samples.length, 1);
    assert.equal(payload.samples[0].stageId, "work-implementation");
    assert.equal(payload.samples[0].harnessProblemsCount, 2);
    assert.deepEqual(payload.samples[0].harnessProblems, [
      "tool blocked",
      "missing file",
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("workflows uphold Wave 2 harness problem upload, detect-failed-shell, alerting, and escalationEffort contracts", () => {
  const executeAgent = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/_execute-agent.yml"),
    "utf8",
  );
  assert.match(
    executeAgent,
    /if:\s*\$\{\{\s*always\(\)\s*&&\s*!cancelled\(\)\s*\}\}/u,
  );
  assert.match(
    executeAgent,
    /run-result-file:\s*\$\{\{\s*steps\.normalize\.outputs\.run-result-file\s*\}\}/u,
  );
  assert.match(executeAgent, /"detect-failed-shell":\{6\}/u);
  assert.match(
    executeAgent,
    /contains\(steps\.opts\.outputs\.allowed-tools,\s*'Bash'\)/u,
  );
  assert.match(executeAgent, /"harness-problems-json":\{26\}/u);

  const analyzeTelemetry = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/analyze-telemetry.yml"),
    "utf8",
  );
  assert.match(
    analyzeTelemetry,
    /uses:\s*\$\/\.github\/actions\/report-failure-issue/u,
  );
  assert.match(analyzeTelemetry, /marker:\s*harness-problems-telemetry/u);

  const unblockPr = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/unblock-pull-request.yml"),
    "utf8",
  );
  assert.match(unblockPr, /steps\.config\.outputs\.escalation-effort/u);

  const implementWork = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/implement-work-item.yml"),
    "utf8",
  );
  assert.match(implementWork, /deterministic-failure/u);
});

test("capability prompts contain zero retired needs-prototype references and zero ALL-CAPS MUST boosters", () => {
  const capDir = path.join(
    REPO_ROOT,
    "packages/automation-core/src/capabilities",
  );
  const promptFiles = [];
  for (const entry of fs.readdirSync(capDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(capDir, entry.name);
    for (const file of fs.readdirSync(sub)) {
      if (file.endsWith(".md") && file !== "README.md") {
        promptFiles.push(path.join(sub, file));
      }
    }
  }
  assert.ok(promptFiles.length >= 12);
  for (const file of promptFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, /\bMUST\b/u, file);
    assert.doesNotMatch(content, /\bneeds-prototype\b/u, file);
  }
});
