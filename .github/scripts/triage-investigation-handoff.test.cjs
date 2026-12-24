"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");
const { crc32, deflateRawSync } = require("node:zlib");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const load = () => import("../actions/resolve-triage-investigation-handoff/resolve-handoff.mjs");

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
  const { calls, fetchImpl } = fakeGithub(zipOf("triage-handoff.json", HANDOFF));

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
  const { fetchImpl } = fakeGithub(zipOf("triage-handoff.json", '{"schemaVersion":1}', 8));
  const decision = await resolveHandoffFromRun({ ...RUN, fetchImpl });
  assert.equal(decision.shouldInvoke, false);
  assert.equal(decision.reason, "Missing valid workItemRef with string WorkItemId");
});

test("each decision field is written as one step output, line breaks included", async (t) => {
  const traceparent = `${TRACEPARENT}\nreason=second-line`;
  const zip = zipOf("triage-handoff.json", JSON.stringify({ ...JSON.parse(HANDOFF), traceparent }));
  const server = http.createServer((request, response) => {
    response.end(
      request.url.endsWith("/zip")
        ? zip
        : JSON.stringify({
            artifacts: [{ id: 7, name: "automation-triage-handoff" }],
          }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const output = path.join(makeTemporaryDirectory("handoff-output-"), "output");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [path.join(__dirname, "../actions/resolve-triage-investigation-handoff/resolve-handoff.mjs")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        HANDOFF_RUN_ID: RUN.runId,
        HANDOFF_RUN_CONCLUSION: RUN.runConclusion,
        HANDOFF_REPOSITORY: RUN.repository,
        HANDOFF_GITHUB_TOKEN: RUN.token,
        HANDOFF_API_URL: `http://127.0.0.1:${server.address().port}`,
      },
    },
  );
  assert.equal(
    stdout,
    '{"shouldInvoke":true,"issueNumber":"42","commandLabel":"needs-exploration","reason":"handoff-validated"}\n',
  );
  const written = fs.readFileSync(output, "utf8");
  const [, delimiter] = /^traceparent<<(EOF_\w+)$/mu.exec(written) ?? [];
  assert.equal(
    written,
    [
      "should-invoke=true",
      "issue-number=42",
      "command-label=needs-exploration",
      `traceparent<<${delimiter}`,
      traceparent,
      delimiter,
      "reason=handoff-validated",
      "",
    ].join("\n"),
  );
});
