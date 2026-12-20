"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const workflowPath = path.join(
  __dirname,
  "..",
  "workflows",
  "sync-standards.yml",
);
const workflowLines = fs.readFileSync(workflowPath, "utf8").split(/\r?\n/u);
const stepIndex = workflowLines.findIndex((line) =>
  line.includes("- name: Merge blocked trust-root sync PR via ruleset bypass"),
);
const scriptPath = path.join(
  __dirname,
  "..",
  "actions",
  "merge-sync-pr-on-bypass",
  "direct-merge.cjs",
);
const scriptSource = fs.readFileSync(scriptPath, "utf8");
const { mergeSyncPrOnBypass } = require(scriptPath);

const HEAD = "1111111111111111111111111111111111111111";
const MOVED_HEAD = "2222222222222222222222222222222222222222";

async function runDirectMerge({
  owner = "melodic-software",
  repo = "azure-iac",
  prNumber = 325,
  states = [{ state: "OPEN", mergeStateStatus: "BLOCKED", headRefOid: HEAD }],
  waitSeconds = 5,
  pollSeconds = 0,
  mergeResults = [],
} = {}) {
  let reads = 0;
  let attempts = 0;
  const mergeCalls = [];
  const infos = [];
  const outputs = {};
  const github = {
    graphql: async () => {
      const snap = states[Math.min(reads, states.length - 1)];
      reads += 1;
      if (!snap) return { repository: { pullRequest: null } };
      return {
        repository: {
          pullRequest: {
            state: snap.state ?? "OPEN",
            mergeStateStatus: snap.mergeStateStatus ?? "UNKNOWN",
            headRefOid: snap.headRefOid ?? HEAD,
            autoMergeRequest:
              snap.autoMergeRequest === undefined
                ? { enabledAt: "2026-12-17T00:00:00Z" }
                : snap.autoMergeRequest,
          },
        },
      };
    },
    rest: {
      pulls: {
        merge: async (params) => {
          mergeCalls.push(params);
          const result = mergeResults[attempts];
          attempts += 1;
          if (result instanceof Error) throw result;
          return { data: { merged: true } };
        },
      },
    },
  };
  const core = {
    info: (m) => infos.push(m),
    warning: (m) => infos.push(m),
    setFailed: (m) => {
      throw new Error(`unexpected setFailed: ${m}`);
    },
    setOutput: (k, v) => {
      outputs[k] = v;
    },
  };
  await mergeSyncPrOnBypass({
    github,
    core,
    sleep: async () => {},
    env: {
      OWNER: owner,
      REPO: repo,
      PR_NUMBER: String(prNumber),
      DIRECT_MERGE_WAIT_SECONDS: String(waitSeconds),
      DIRECT_MERGE_POLL_SECONDS: String(pollSeconds),
    },
  });
  return { mergeCalls, infos, outputs };
}

test("sync-standards.yml runs direct merge only for azure-iac after arming succeeds", () => {
  assert.notEqual(stepIndex, -1);
  const block = workflowLines.slice(stepIndex, stepIndex + 10).join("\n");
  assert.match(
    block,
    /if: steps\.arm\.outputs\.armed == 'true' && matrix\.repo == 'melodic-software\/azure-iac'/u,
  );
  assert.match(block, /uses: \$\/\.github\/actions\/merge-sync-pr-on-bypass/u);
});

test("readPull queries only pull-request fields and never statusCheckRollup (which requires checks:read)", () => {
  assert.doesNotMatch(scriptSource, /statusCheckRollup/u);
});

test("merges an already-ready BLOCKED PR immediately with pinned head SHA", async () => {
  const { mergeCalls, outputs } = await runDirectMerge();
  assert.equal(outputs.merged, "true");
  assert.deepEqual(mergeCalls, [
    {
      owner: "melodic-software",
      repo: "azure-iac",
      pull_number: 325,
      merge_method: "squash",
      sha: HEAD,
    },
  ]);
});

test("retries across HTTP 405 not-ready responses until required checks pass and merge succeeds", async () => {
  const notReady = Object.assign(
    new Error("Required status check is pending"),
    {
      status: 405,
    },
  );
  const { mergeCalls, outputs } = await runDirectMerge({
    states: [
      { mergeStateStatus: "BLOCKED" },
      { mergeStateStatus: "BLOCKED" },
      { mergeStateStatus: "BLOCKED" },
    ],
    mergeResults: [notReady, notReady, null],
  });
  assert.equal(outputs.merged, "true");
  assert.equal(mergeCalls.length, 3);
  assert.equal(mergeCalls[2].sha, HEAD);
});

test("never merges if headRefOid changes while waiting", async () => {
  const notReady = Object.assign(new Error("Pending"), { status: 405 });
  const { mergeCalls, outputs } = await runDirectMerge({
    states: [
      { mergeStateStatus: "BLOCKED", headRefOid: HEAD },
      { mergeStateStatus: "BLOCKED", headRefOid: MOVED_HEAD },
    ],
    mergeResults: [notReady],
  });
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 1);
});

test("stops immediately if auto-merge is disabled while waiting", async () => {
  const notReady = Object.assign(new Error("Pending"), { status: 405 });
  const { mergeCalls, outputs, infos } = await runDirectMerge({
    states: [
      { mergeStateStatus: "BLOCKED" },
      { mergeStateStatus: "BLOCKED", autoMergeRequest: null },
    ],
    mergeResults: [notReady],
  });
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 1);
  assert.ok(infos.some((m) => m.includes("Auto-merge is no longer enabled")));
});

test("stops immediately on non-405 error and logs quietly without leaking target error details", async () => {
  const forbidden = Object.assign(new Error("secret target path details"), {
    status: 403,
  });
  const { mergeCalls, outputs, infos } = await runDirectMerge({
    mergeResults: [forbidden],
  });
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 1);
  assert.ok(infos.some((m) => m.includes("Direct squash merge skipped")));
  assert.ok(infos.every((m) => !m.includes("secret target path details")));
});

test("stops polling after consecutive HTTP 405 responses reach the cap", async () => {
  const notReady = Object.assign(new Error("Required status check failed"), {
    status: 405,
  });
  const { mergeCalls, outputs, infos } = await runDirectMerge({
    waitSeconds: 360,
    states: Array.from({ length: 10 }, () => ({ mergeStateStatus: "BLOCKED" })),
    mergeResults: Array.from({ length: 10 }, () => notReady),
  });
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 3);
  assert.ok(infos.some((m) => m.includes("returned HTTP 405 3 times")));
});
