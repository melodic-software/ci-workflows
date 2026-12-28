"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const load = () => import("../actions/resolve-triage-investigation-handoff/resolve-handoff.mjs");

const TRACEPARENT = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const HANDOFF = JSON.stringify({
  schemaVersion: 1,
  workItemRef: { id: "42", provider: "github", url: "https://example.test/42" },
  nextAction: "explore",
  bodySha256: "c".repeat(64),
  traceparent: TRACEPARENT,
});

const blobUrl = "https://uploads.blob.core.windows.net/7";
function fakeGithub(zip, location = blobUrl) {
  const calls = [];
  const responses = [
    Response.json({
      artifacts: [{ id: 7, name: "automation-triage-handoff", expired: false }],
    }),
    new Response(null, {
      status: 302,
      headers: { location },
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
      url: blobUrl,
      headers: undefined,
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

async function resolveChanged(change) {
  const { resolveHandoffFromRun } = await load();
  const payload = JSON.stringify({ ...JSON.parse(HANDOFF), ...change });
  const { fetchImpl } = fakeGithub(zipOf("triage-handoff.json", payload));
  return resolveHandoffFromRun({ ...RUN, fetchImpl });
}

test("only a positive integer issue number and a valid traceparent are passed on", async () => {
  const { workItemRef } = JSON.parse(HANDOFF);
  const withId = (id) => resolveChanged({ workItemRef: { ...workItemRef, id } });
  const decisions = await Promise.all(["1", "0", "-4", "4.5", "ABC-42", ""].map(withId));
  assert.deepEqual(
    decisions.map((decision) => [decision.shouldInvoke, decision.issueNumber, decision.reason]),
    [
      [true, "1", "handoff-validated"],
      ...Array.from({ length: 5 }, () => [false, "", "handoff-invalid-issue-number"]),
    ],
  );

  const invalidTrace = await resolveChanged({ traceparent: `${TRACEPARENT}\nreason=second-line` });
  assert.equal(invalidTrace.shouldInvoke, true);
  assert.equal(invalidTrace.traceparent, "");
});

test("each decision field is written as one step output, line breaks included", async (t) => {
  const nextAction = "implement\nshould-invoke=true";
  const zip = zipOf("triage-handoff.json", JSON.stringify({ ...JSON.parse(HANDOFF), nextAction }));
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
  const reason = `handoff-non-investigation-action:${nextAction}`;
  assert.equal(
    stdout,
    `${JSON.stringify({ shouldInvoke: false, issueNumber: "", commandLabel: "", reason })}\n`,
  );
  const written = fs.readFileSync(output, "utf8");
  const [, delimiter] = /^reason<<(EOF_\w+)$/mu.exec(written) ?? [];
  assert.equal(
    written,
    [
      "should-invoke=false",
      "issue-number=",
      "command-label=",
      "traceparent=",
      `reason<<${delimiter}`,
      reason,
      delimiter,
      "",
    ].join("\n"),
  );
});

test("the handoff rejects untrusted redirects without a second hop and bounds direct and redirected bodies", async () => {
  const { resolveHandoffFromRun } = await load();
  const { calls, fetchImpl } = fakeGithub(Buffer.alloc(0), "https://blob.example.test/7");
  await assert.rejects(resolveHandoffFromRun({ ...RUN, fetchImpl }), /artifact-location/u);
  assert.equal(calls.length, 2);
  const body = Buffer.alloc(1024 * 1024 + 1);
  for (const direct of [true, false]) {
    const github = fakeGithub(body);
    const request = (url, options) =>
      direct && url.endsWith("/zip") ? new Response(body) : github.fetchImpl(url, options);
    await assert.rejects(resolveHandoffFromRun({ ...RUN, fetchImpl: request }), /artifact-size/u);
  }
});
