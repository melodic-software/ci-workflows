"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const zlib = require("node:zlib");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const PERMISSION_RANK = Object.freeze({ none: 0, read: 1, write: 2 });

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function mergePermissions(target, perms) {
  if (!perms) return;
  if (typeof perms === "string") {
    target["*"] = perms;
    return;
  }
  for (const [scope, level] of Object.entries(perms)) {
    const rank = PERMISSION_RANK[level] ?? 99;
    const prevRank = PERMISSION_RANK[target[scope]] ?? -1;
    if (rank > prevRank) {
      target[scope] = level;
    }
  }
}

function computeTransitivePermissionUnion(workflowFile, visited = new Set()) {
  if (visited.has(workflowFile)) return {};
  visited.add(workflowFile);
  const { doc } = readWorkflow(workflowFile);
  const union = {};
  mergePermissions(union, doc.permissions);
  for (const job of Object.values(doc.jobs ?? {})) {
    mergePermissions(union, job?.permissions);
    if (typeof job?.uses === "string") {
      const match = /^\$\/\.github\/workflows\/([^/]+\.ya?ml)$/u.exec(job.uses);
      if (match) {
        mergePermissions(
          union,
          computeTransitivePermissionUnion(match[1], visited),
        );
      }
    }
  }
  return union;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, deflate = false } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content)
      ? content
      : Buffer.from(String(content), "utf8");
    const dataBuf = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;
    const crc = zlib.crc32(rawBuf) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test("factory-intake.yml transitive job permission union never exceeds { contents: read, issues: write }", () => {
  const { doc } = readWorkflow("factory-intake.yml");
  assert.equal(
    doc.jobs["chain-dossier"],
    undefined,
    "factory-intake.yml must not nest chain-dossier (causes caller startup_failure)",
  );
  assert.equal(
    doc.on.workflow_call.inputs["broker-url"],
    undefined,
    "factory-intake.yml must not declare broker-url input",
  );
  assert.equal(
    doc.on.workflow_call.inputs["broker-audience"],
    undefined,
    "factory-intake.yml must not declare broker-audience input",
  );

  const union = computeTransitivePermissionUnion("factory-intake.yml");
  assert.deepEqual(
    union,
    { contents: "read", issues: "write" },
    `factory-intake.yml transitive permission union must stay strictly { contents: read, issues: write }, got ${JSON.stringify(union)}`,
  );

  assert.equal(
    doc.on.workflow_call.outputs["dossier-command"]?.value,
    `\${{ jobs.apply-triage.outputs.dossier-command }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs["dossier-chain-allowed"]?.value,
    `\${{ jobs.apply-triage.outputs.dossier-chain-allowed }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs["dossier-chain-reason"]?.value,
    `\${{ jobs.apply-triage.outputs.dossier-chain-reason }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs["dossier-chained"],
    undefined,
    "factory-intake.yml must not reference removed chain-dossier job in workflow_call outputs",
  );

  const applySteps = doc.jobs["apply-triage"].steps;
  const stageHandoff = applySteps.find((s) => s.id === "stage-dossier-handoff");
  assert.ok(
    stageHandoff,
    "apply-triage must define stage-dossier-handoff step",
  );
  assert.equal(stageHandoff.uses, "$/.github/actions/run-factory-core");
  assert.equal(stageHandoff.with?.command, "build-intake-dossier-handoff");

  const uploadHandoff = applySteps.find(
    (s) =>
      typeof s.uses === "string" &&
      s.uses.startsWith("actions/upload-artifact@") &&
      s.with?.name === "factory-intake-dossier-handoff",
  );
  assert.ok(
    uploadHandoff,
    "apply-triage must upload factory-intake-dossier-handoff artifact",
  );
  assert.equal(uploadHandoff.with?.["retention-days"], 1);
  assert.notEqual(uploadHandoff.with?.archive, false);
});

test("resolve-intake-dossier-handoff action contract is declarative and resolves artifacts fail-closed", async () => {
  const actionDir = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "resolve-intake-dossier-handoff",
  );
  const actionYml = fs.readFileSync(path.join(actionDir, "action.yml"), "utf8");
  assert.doesNotMatch(
    actionYml,
    /\u2014/u,
    "action.yml must contain zero em-dashes",
  );
  const actionDoc = parseWorkflow(actionYml);
  assert.equal(actionDoc.runs?.using, "composite");
  for (const step of actionDoc.runs.steps) {
    if (typeof step.run === "string") {
      assert.equal(
        step.run.trim().split("\n").length,
        1,
        "resolve-intake-dossier-handoff action.yml must not embed multi-line inline scripts",
      );
    }
  }

  const { extractFileFromZipBuffer, resolveHandoffFromRun } = await import(
    path.join(actionDir, "resolve-handoff.mjs")
  );

  const validPayload = {
    issueNumber: 91,
    commandLabel: "needs-exploration",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa00a902b7-01",
  };
  const deflatedZip = buildZipBuffer([
    {
      name: "handoff.json",
      content: JSON.stringify(validPayload),
      deflate: true,
    },
  ]);
  const storedZip = buildZipBuffer([
    {
      name: "handoff.json",
      content: JSON.stringify(validPayload),
      deflate: false,
    },
  ]);
  assert.equal(
    extractFileFromZipBuffer(deflatedZip, "handoff.json"),
    JSON.stringify(validPayload),
  );
  assert.equal(
    extractFileFromZipBuffer(storedZip, "handoff.json"),
    JSON.stringify(validPayload),
  );

  const traversalZip = buildZipBuffer([
    { name: "../handoff.json", content: JSON.stringify(validPayload) },
  ]);
  assert.equal(extractFileFromZipBuffer(traversalZip, "handoff.json"), null);

  let fetchCount = 0;
  const skipped = await resolveHandoffFromRun({
    runId: "999",
    runConclusion: "failure",
    repository: "melodic-software/claude-code-plugins",
    token: "ghs_test",
    fetchImpl: async () => {
      fetchCount += 1;
      throw new Error("should not call fetch on non-success run");
    },
  });
  assert.equal(skipped.shouldInvoke, false);
  assert.equal(skipped.reason, "source-run-not-success");
  assert.equal(fetchCount, 0);

  const missingArtifact = await resolveHandoffFromRun({
    runId: "999",
    runConclusion: "success",
    repository: "melodic-software/claude-code-plugins",
    token: "ghs_test",
    fetchImpl: async () =>
      new Response(JSON.stringify({ total_count: 0, artifacts: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(missingArtifact.shouldInvoke, false);
  assert.equal(missingArtifact.reason, "handoff-artifact-missing");

  const seenRequests = [];
  const resolved = await resolveHandoffFromRun({
    runId: "1001",
    runConclusion: "success",
    repository: "melodic-software/claude-code-plugins",
    token: "ghs_secret_token",
    fetchImpl: async (url, init) => {
      seenRequests.push({ url: String(url), headers: init?.headers ?? {} });
      if (String(url).includes("/actions/runs/1001/artifacts")) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            artifacts: [
              {
                id: 555,
                name: "factory-intake-dossier-handoff",
                expired: false,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).includes("/actions/artifacts/555/zip")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://blob.example.test/artifact.zip" },
        });
      }
      if (String(url) === "https://blob.example.test/artifact.zip") {
        return new Response(deflatedZip, { status: 200 });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  assert.deepEqual(resolved, {
    shouldInvoke: true,
    reason: "valid-handoff",
    issueNumber: "91",
    commandLabel: "needs-exploration",
    traceparent: validPayload.traceparent,
  });
  const blobReq = seenRequests.find(
    (r) => r.url === "https://blob.example.test/artifact.zip",
  );
  assert.ok(blobReq, "must follow redirect to blob download URL");
  assert.equal(
    blobReq.headers.Authorization,
    undefined,
    "must not forward GitHub Authorization header to redirected blob URL",
  );

  const badZip = buildZipBuffer([
    {
      name: "handoff.json",
      content: JSON.stringify({
        issueNumber: 91,
        commandLabel: "prune",
        traceparent: "",
      }),
    },
  ]);
  const rejected = await resolveHandoffFromRun({
    runId: "1002",
    runConclusion: "success",
    repository: "melodic-software/claude-code-plugins",
    token: "ghs_test",
    fetchImpl: async (url) => {
      if (String(url).includes("/artifacts?")) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            artifacts: [
              {
                id: 556,
                name: "factory-intake-dossier-handoff",
                expired: false,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(badZip, { status: 200 });
    },
  });
  assert.equal(rejected.shouldInvoke, false);
  assert.equal(rejected.reason, "invalid-command-label");
});

test("run-factory-core build-intake-dossier-handoff writes canonical handoff.json", async () => {
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const tmpDir = makeTemporaryDirectory("intake-handoff-cmd-");
  const inputFile = path.join(tmpDir, "handoff-input.json");
  const outputFile = path.join(tmpDir, "out", "handoff.json");
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa00a902b7-01";
  fs.writeFileSync(
    inputFile,
    JSON.stringify({
      issueNumber: 88,
      commandLabel: "needs-prototype",
      outputFile,
    }),
    "utf8",
  );
  const result = executeCommand({
    command: "build-intake-dossier-handoff",
    workspaceDir: tmpDir,
    payloadFile: inputFile,
    traceparent,
  });
  assert.equal(
    result.outputs["handoff-artifact-name"],
    "factory-intake-dossier-handoff",
  );
  const written = JSON.parse(fs.readFileSync(outputFile, "utf8"));
  assert.deepEqual(written, {
    issueNumber: 88,
    commandLabel: "needs-prototype",
    traceparent,
  });
});
