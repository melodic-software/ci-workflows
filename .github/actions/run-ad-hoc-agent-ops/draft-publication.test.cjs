"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { readAssignments } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const REPORT = {
  status: "changes-proposed",
  summary: "The parser refuses duplicate keys.",
  changes: ["A duplicate key is an error."],
  findings: [],
  files_changed: ["src/parser.ts"],
  checks: [{ command: "npm test", result: "failed", detail: "3 of 28 tests fail." }],
  remaining_work: [],
  harness_problems: [],
};

async function publish({ mode = "draft-pr", report = REPORT, env = {} } = {}) {
  const { runPublish } = await import("./publish.mjs");
  const root = makeTemporaryDirectory("ad-hoc-draft-");
  const file = (name) => path.join(root, name);
  if (report) fs.writeFileSync(file("structured.json"), JSON.stringify(report));
  fs.writeFileSync(file("changes.patch"), "diff --git a/src/parser.ts b/src/parser.ts\n");
  const requests = [];
  await runPublish({
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      AD_HOC_OPERATION: "publish",
      CAPABILITY: "custom",
      MODE: mode,
      AGENT_OUTCOME: "success",
      PUSHED: "true",
      TARGET_BRANCH: "automation/ad-hoc-custom-42",
      GITHUB_REPOSITORY: "acme/demo",
      GITHUB_RUN_ID: "42",
      STRUCTURED_OUTPUT_PATH: file("structured.json"),
      PATCH_PATH: file("changes.patch"),
      REPORT_DIR: file("report"),
      GITHUB_OUTPUT: file("output"),
      ...env,
    },
    openDraftPr: async (request) => {
      requests.push(request);
      return { number: "7", url: "https://github.com/acme/demo/pull/7" };
    },
  });
  return {
    requests,
    outputs: readAssignments(fs.readFileSync(file("output"), "utf8")),
    result: JSON.parse(fs.readFileSync(file("report/result.json"), "utf8")),
    markdown: fs.readFileSync(file("report/report.md"), "utf8"),
  };
}

test("a change that the scan withheld ends as failed and says so, whatever the agent reported", async () => {
  for (const status of ["changes-proposed", "clean"]) {
    const { requests, outputs, result } = await publish({
      report: { ...REPORT, status },
      env: {
        AD_HOC_OPERATION: "evaluate",
        PATCH_PATH: "",
        PUSHED: "false",
        PUSH_RESULT: "failure",
        PUSH_REJECTED_REASON: "notes.txt:1: GitHub PAT",
      },
    });
    assert.equal(requests.length, 0);
    assert.equal(outputs.outcome, "failed");
    assert.equal(result.publishBlockedReason, "Nothing was pushed: notes.txt:1: GitHub PAT");
  }
});

test("a change without the file that the scan did not read becomes a draft, and its text and its stored report name the file", async () => {
  const reason = "left out: image.bin (1048578 bytes) is over 1048576 bytes and not text.";
  const { requests, result, markdown } = await publish({
    env: { PUSH_RESULT: "success", PUSH_REJECTED_REASON: reason },
  });
  assert.equal(requests[0].draft, true);
  const line = `- Not published: ${reason}`;
  assert.ok(requests[0].body.includes(`This change is not finished:\n\n${line}`), requests[0].body);
  assert.ok(markdown.includes(line), markdown);
  assert.deepEqual(result.gaps.unfinished, [`Not published: ${reason}`]);
  const refused = await publish({
    env: {
      PUSHED: "false",
      PUSH_RESULT: "failure",
      PUSH_REJECTED_REASON: "notes.txt:1: GitHub PAT",
    },
  });
  assert.deepEqual(refused.requests, []);
  assert.equal(refused.result.publishBlockedReason, "Nothing was pushed: notes.txt:1: GitHub PAT");
});

test("a change with a failed check becomes a draft, and result.json tells it from a proven one", async () => {
  const { requests, outputs, result } = await publish();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].draft, true);
  assert.match(requests[0].body, /^- `npm test`: failed \(3 of 28 tests fail/mu);
  assert.ok(requests[0].body.includes("(https://github.com/acme/demo/actions/runs/42)"));
  assert.equal(outputs["pr-number"], "7");
  assert.equal(outputs["task-result"], "success");
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.outcome, "changes-unverified");
  assert.deepEqual(result.gaps.failed, ["Checks failed: `npm test`: 3 of 28 tests fail."]);
});

test("a change of an agent that stopped at its limit of turns becomes a draft without its report", async () => {
  const { requests, outputs, result } = await publish({
    report: null,
    env: { AGENT_OUTCOME: "failure", AGENT_FAILURE_CLASS: "max-turns", AGENT_MAX_TURNS: "45" },
  });
  assert.equal(requests[0].draft, true);
  assert.equal(requests[0].title, "chore(ad-hoc): custom (42)");
  assert.match(
    requests[0].body,
    /^## Summary\n\nThis change is not finished:\n\n- The agent stopped at its limit of 45 turns\./u,
  );
  assert.equal(outputs["task-result"], "failure");
  assert.equal(result.outcome, "changes-unfinished");
});

test("a change of an agent that stopped at its time limit becomes a draft that says so", async () => {
  const { requests, outputs, result } = await publish({
    report: null,
    env: { AGENT_OUTCOME: "failure", AGENT_FAILURE_CLASS: "timeout" },
  });
  assert.equal(requests[0].draft, true);
  assert.match(
    requests[0].body,
    /^## Summary\n\nThis change is not finished:\n\n- The agent stopped at its time limit\./u,
  );
  assert.equal(outputs["task-result"], "failure");
  assert.equal(result.outcome, "changes-unfinished");
});

test("a change of an agent that its limit of subagents stopped becomes a draft, and its text and its stored report name the setting", async () => {
  const summary = path.join(makeTemporaryDirectory("ad-hoc-summary-"), "summary.md");
  const { requests, outputs, result, markdown } = await publish({
    report: null,
    env: {
      AGENT_OUTCOME: "failure",
      AGENT_FAILURE_CLASS: "subagent-limit",
      AGENT_HARNESS_SETTINGS: '{"claude-code":{"maxSubagents":30}}',
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  const reason =
    "- The agent was stopped by its limit of 30 subagents, the setting `execution.harnessSettings.claude-code.maxSubagents` of `automation.json`.";
  assert.equal(requests[0].draft, true);
  const opening = `## Summary\n\nThis change is not finished:\n\n${reason}`;
  assert.ok(requests[0].body.startsWith(opening), requests[0].body);
  assert.ok(markdown.includes(`## Not finished\n\n${reason}`));
  assert.equal(fs.existsSync(summary), false);
  assert.equal(outputs["task-result"], "failure");
  assert.equal(result.outcome, "changes-unfinished");
});

test("an agent that stopped at its time limit without a change opens nothing and ends as failed", async () => {
  const { requests, outputs, result } = await publish({
    report: null,
    env: {
      AGENT_OUTCOME: "failure",
      AGENT_FAILURE_CLASS: "timeout",
      PATCH_PATH: "",
      PUSHED: "false",
      PUSH_RESULT: "skipped",
    },
  });
  assert.equal(requests.length, 0);
  assert.equal(outputs.outcome, "failed");
  assert.match(result.publishBlockedReason, /time limit|timeout/u);
});

test("a patch that the push rejected, such as one with a secret, opens nothing in any mode", async () => {
  const checks = [{ command: "npm test", result: "passed", detail: "" }];
  for (const mode of ["draft-pr", "pr"]) {
    const { requests, outputs, result } = await publish({
      mode,
      report: { ...REPORT, checks },
      env: { PUSHED: "false", PUSH_RESULT: "failure" },
    });
    assert.deepEqual(requests, []);
    assert.equal(outputs["should-publish"], "false");
    assert.equal(result.outcome, "failed");
    assert.match(result.publishBlockedReason, /patch was rejected/u);
  }
});
