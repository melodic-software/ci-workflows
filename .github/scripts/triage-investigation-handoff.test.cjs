"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { crc32, deflateRawSync } = require("node:zlib");

const load = () =>
  import("../actions/resolve-triage-investigation-handoff/resolve-handoff.mjs");

const TRACEPARENT = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const HANDOFF = JSON.stringify({
  schemaVersion: 1,
  workItemRef: { id: "42", provider: "github", url: "https://example.test/42" },
  nextAction: "explore",
  bodySha256: "c".repeat(64),
  traceparent: TRACEPARENT,
});

function zipOf(name, text, method = 0) {
  const nameBytes = Buffer.from(name);
  const raw = Buffer.from(text);
  const data = method === 8 ? deflateRawSync(raw) : raw;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc32(raw), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc32(raw), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  const centralOffset = local.length + nameBytes.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, nameBytes, data, central, nameBytes, end]);
}

function fakeGithub(zip) {
  const calls = [];
  const responses = [
    Response.json({
      artifacts: [{ id: 7, name: "automation-triage-handoff", expired: false }],
    }),
    new Response(null, {
      status: 302,
      headers: { location: "https://blob.example.test/7" },
    }),
    new Response(zip),
  ];
  return {
    calls,
    fetchImpl: async (url, { headers }) => {
      calls.push({ url, headers });
      return responses.shift();
    },
  };
}

const RUN = {
  runId: "123",
  runConclusion: "success",
  repository: "owner/repo",
  token: "test-token",
  apiUrl: "https://api.example.test",
};

test("a valid handoff artifact is accepted and the token stays on GitHub API requests", async () => {
  const { resolveHandoffFromRun } = await load();
  const { calls, fetchImpl } = fakeGithub(
    zipOf("triage-handoff.json", HANDOFF),
  );

  assert.deepEqual(await resolveHandoffFromRun({ ...RUN, fetchImpl }), {
    shouldInvoke: true,
    reason: "handoff-validated",
    issueNumber: "42",
    commandLabel: "needs-exploration",
    traceparent: TRACEPARENT,
  });

  const apiHeaders = {
    Authorization: "Bearer test-token",
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "melodic-software-ci-workflows",
  };
  assert.deepEqual(calls, [
    {
      url: "https://api.example.test/repos/owner/repo/actions/runs/123/artifacts?name=automation-triage-handoff&per_page=10",
      headers: apiHeaders,
    },
    {
      url: "https://api.example.test/repos/owner/repo/actions/artifacts/7/zip",
      headers: apiHeaders,
    },
    {
      url: "https://blob.example.test/7",
      headers: { "User-Agent": "melodic-software-ci-workflows" },
    },
  ]);
});

test("a run that did not succeed is rejected before any request", async () => {
  const { resolveHandoffFromRun } = await load();
  const { calls, fetchImpl } = fakeGithub(Buffer.alloc(0));
  const decision = await resolveHandoffFromRun({
    ...RUN,
    runConclusion: "failure",
    fetchImpl,
  });
  assert.equal(decision.shouldInvoke, false);
  assert.equal(decision.reason, "source-run-not-success");
  assert.deepEqual(calls, []);
});

test("a payload without a work item reference is rejected with the validator's reason", async () => {
  const { resolveHandoffFromRun } = await load();
  const { fetchImpl } = fakeGithub(
    zipOf("triage-handoff.json", '{"schemaVersion":1}', 8),
  );
  const decision = await resolveHandoffFromRun({ ...RUN, fetchImpl });
  assert.equal(decision.shouldInvoke, false);
  assert.equal(
    decision.reason,
    "Missing valid workItemRef with string WorkItemId",
  );
});
