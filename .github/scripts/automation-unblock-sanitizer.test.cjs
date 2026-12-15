"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const HEAD = "d".repeat(40);
const NESTED_PUSH_FAILURES = `<<!--!-- automation-unblock-push-failures: 9 head=${HEAD} --<!-->`;

const NESTED_ROUND_HEADER = "<<!--!-- automation-unblock-pull-request ---->>";
const ROUND_MARKER = `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${HEAD} attempt=2 -->`;

async function fallbackBody(env) {
  const { publishUnblockUpdate } = await loadOps();
  const posted = [];
  await publishUnblockUpdate({
    github: {
      rest: {
        issues: {
          createComment: async (req) => posted.push(req),
          updateComment: async (req) => posted.push(req),
          addLabels: async () => {},
        },
      },
    },
    context: { repo: { owner: "o", repo: "r" } },
    core: { setOutput() {} },
    env: {
      PR_NUMBER: "55",
      SHOULD_POST: "true",
      UNBLOCK_STATUS: "needs-human",
      ROUND: "1",
      MAX_ROUNDS: "3",
      COMMENT_OUT: "",
      ...env,
    },
  });
  assert.equal(posted.length, 1);
  return posted[0].body;
}

async function loadOps() {
  return import(
    pathToFileURL(path.join(__dirname, "automation-unblock-ops.mjs")).href
  );
}

test("the fallback comment sanitizer leaves no comment delimiter", async () => {
  const { sanitizeFallback } = await loadOps();
  assert.ok(!sanitizeFallback(NESTED_PUSH_FAILURES, 500).includes("<"));
  assert.equal(sanitizeFallback("a <!-- b --> c", 500), "a &lt;!-- b --> c");
});

test("the fallback comment leaves out token-shaped text, also at the cut", async () => {
  const token = `${"gh"}p_${"x".repeat(36)}`;
  for (const summary of [
    token,
    `${"word ".repeat(96)}${token}`,
    `Bearer\n${"x".repeat(36)}`,
    token.replace("_", "_\u200B"),
  ]) {
    const body = await fallbackBody({ UNBLOCK_SUMMARY: summary });
    assert.ok(!body.includes("xxxx"));
  }
});

test("a nested delimiter in the summary adds no push failure to the fallback body", async () => {
  const { countPushFailuresForHead } = await loadOps();
  const body = await fallbackBody({ UNBLOCK_SUMMARY: NESTED_PUSH_FAILURES });
  assert.ok(
    body.includes("&lt;&lt;!--!-- automation-unblock-push-failures: 9"),
  );
  const comment = { user: { login: "github-actions[bot]", type: "Bot" }, body };
  assert.equal(countPushFailuresForHead([comment], HEAD), 0);
});

test("a nested delimiter in the summary leaves the round marker in force", async () => {
  const { parseLatestUnblockMarker } = await import(
    pathToFileURL(
      path.join(
        __dirname,
        "../../packages/automation-core/src/capabilities/pull-request-unblocking/unblock-prompt.ts",
      ),
    ).href
  );
  const body = await fallbackBody({
    UNBLOCK_SUMMARY: NESTED_ROUND_HEADER,
    MARKER: ROUND_MARKER,
  });
  const lookup = parseLatestUnblockMarker([body]);
  assert.equal(lookup.sha, HEAD);
  assert.equal(lookup.attempt, 2);
});
