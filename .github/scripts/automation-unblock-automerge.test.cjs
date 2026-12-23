"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

const OLD_SHA = "1".repeat(40);
const NEW_SHA = "9".repeat(40);
const BASE_SHA = "2".repeat(40);

function b64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

const CONTEXT = { repo: { owner: "acme", repo: "demo" } };

function recordingCore() {
  const outputs = {};
  const infos = [];
  const warnings = [];
  const core = {
    info: (message) => infos.push(message),
    warning: (message) => warnings.push(message),
    setOutput: (name, value) => {
      outputs[name] = String(value);
    },
  };
  return { core, outputs, infos, warnings };
}

async function runStaleSync({
  prNumber,
  targetBranch,
  commitMessage = `chore(unblock): merge main into ${targetBranch}`,
  pullRequest,
  rearm = () => ({}),
}) {
  const { syncStaleBaseBranch } = await loadEsm("automation-unblock-ops.mjs");
  const mergeCalls = [];
  const rearmCalls = [];
  const stateReads = [];
  const { core, ...recorded } = recordingCore();
  await syncStaleBaseBranch({
    github: {
      graphql: async (query, variables) => {
        if (/enablePullRequestAutoMerge/u.test(query)) {
          rearmCalls.push(variables);
          return rearm(variables);
        }
        stateReads.push({ query, variables });
        return {
          repository: {
            pullRequest: { id: `PR_kwDO${prNumber}`, ...pullRequest },
          },
        };
      },
      rest: {
        repos: {
          merge: async (params) => {
            mergeCalls.push(params);
            return { status: 201, data: { sha: NEW_SHA } };
          },
        },
      },
    },
    context: CONTEXT,
    core,
    env: {
      PR_NUMBER: String(prNumber),
      STALE_BASE_PLAN_JSON: JSON.stringify({
        shouldMerge: true,
        targetBranch,
        sourceRef: BASE_SHA,
        commitMessage,
        conflictAction: "escalate",
        hasAgentWork: true,
      }),
    },
  });
  return { ...recorded, mergeCalls, rearmCalls, stateReads };
}

const rearmed = ({ pullRequestId, mergeMethod }) => ({
  enablePullRequestAutoMerge: {
    pullRequest: {
      id: pullRequestId,
      autoMergeRequest: { enabledAt: "2026-12-21T15:00:00Z", mergeMethod },
    },
  },
});

test("unblock:sync-stale-base skips merge cleanly when live isInMergeQueue is true", async () => {
  const { outputs, infos, mergeCalls, rearmCalls, stateReads } =
    await runStaleSync({
      prNumber: 77,
      targetBranch: "feat/queued",
      commitMessage: "chore(unblock): merge main into feat/queued for PR #77",
      pullRequest: {
        isInMergeQueue: true,
        autoMergeRequest: { mergeMethod: "SQUASH" },
      },
    });

  assert.equal(stateReads.length, 1);
  assert.match(stateReads[0].query, /\bisInMergeQueue\b/u);
  assert.deepEqual(stateReads[0].variables, {
    owner: "acme",
    repo: "demo",
    number: 77,
  });
  assert.equal(mergeCalls.length, 0);
  assert.equal(rearmCalls.length, 0);
  assert.equal(outputs["stale-base-outcome"], "skipped");
  assert.equal(outputs["stale-base-verdict"], "exit-no-work");
  assert.equal(outputs["stale-base-commit-sha"], "");
  assert.match(outputs["stale-base-message"], /merge queue/u);
  assert.ok(infos.some((m) => /merge queue/u.test(m)));
});

test("unblock:sync-stale-base re-arms enablePullRequestAutoMerge with exact prior mergeMethod across SQUASH, MERGE, and REBASE", async () => {
  for (const method of ["SQUASH", "MERGE", "REBASE"]) {
    const { outputs, rearmCalls } = await runStaleSync({
      prNumber: 88,
      targetBranch: "feat/automerge",
      commitMessage:
        "chore(unblock): merge main into feat/automerge for PR #88",
      pullRequest: {
        isInMergeQueue: false,
        autoMergeRequest: { mergeMethod: method },
      },
      rearm: rearmed,
    });

    assert.equal(outputs["stale-base-outcome"], "merged");
    assert.equal(outputs["stale-base-verdict"], "exit-synced");
    assert.equal(outputs["stale-base-commit-sha"], NEW_SHA);
    assert.deepEqual(rearmCalls, [
      {
        pullRequestId: "PR_kwDO88",
        mergeMethod: method,
        expectedHeadOid: NEW_SHA,
      },
    ]);
  }
});

test("unblock:sync-stale-base does NOT enable auto-merge when autoMergeRequest was null before push", async () => {
  const { outputs, rearmCalls } = await runStaleSync({
    prNumber: 89,
    targetBranch: "feat/no-automerge",
    pullRequest: { isInMergeQueue: false, autoMergeRequest: null },
  });

  assert.equal(outputs["stale-base-outcome"], "merged");
  assert.equal(outputs["stale-base-verdict"], "exit-synced");
  assert.equal(rearmCalls.length, 0);
});

test("unblock:sync-stale-base logs a clear warning on re-arm failure without failing or discarding the pushed commit", async () => {
  const { outputs, warnings } = await runStaleSync({
    prNumber: 90,
    targetBranch: "feat/rearm-fail",
    pullRequest: {
      isInMergeQueue: false,
      autoMergeRequest: { mergeMethod: "SQUASH" },
    },
    rearm: () => {
      throw new Error(
        "Pull request auto merge is disabled by branch protection",
      );
    },
  });

  assert.equal(outputs["stale-base-outcome"], "merged");
  assert.equal(outputs["stale-base-verdict"], "exit-synced");
  assert.equal(outputs["stale-base-commit-sha"], NEW_SHA);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /pushed commit preserved/u);
  assert.match(warnings[0], /branch protection/u);
});

test("unblock:snapshot-auto-merge, unblock:rearm-automerge, and stageUnblockPublish handle queued skip, re-arm, disabled, and failure gracefully", async () => {
  const { dispatchAutomationScript } = await loadEsm(
    "../actions/run-automation-script/dispatch.mjs",
  );
  const { stageUnblockPublish } = await loadEsm("automation-unblock-ops.mjs");

  const { core, outputs: queuedOutputs } = recordingCore();
  await dispatchAutomationScript("unblock:snapshot-auto-merge", {
    github: {
      graphql: async () => ({
        repository: {
          pullRequest: {
            id: "PR_kwDO101",
            isInMergeQueue: true,
            autoMergeRequest: { mergeMethod: "SQUASH" },
          },
        },
      }),
    },
    context: CONTEXT,
    core,
    env: { PR_NUMBER: "101" },
  });
  assert.deepEqual(queuedOutputs, {
    "in-merge-queue": "true",
    "pr-node-id": "PR_kwDO101",
    "auto-merge-enabled": "true",
    "auto-merge-method": "SQUASH",
  });

  const tmpDir = makeTemporaryDirectory("unblock-merge-queue-skip-");
  try {
    const commentPayload = path.join(tmpDir, "comment.json");
    const summaryPayload = path.join(tmpDir, "summary.json");
    const stageOutputs = {};
    await stageUnblockPublish({
      github: {
        paginate: async () => [],
        rest: { issues: { listComments: async () => ({ data: [] }) } },
      },
      context: CONTEXT,
      core: {
        info() {},
        setOutput: (k, v) => {
          stageOutputs[k] = String(v);
        },
      },
      env: {
        PR_NUMBER: "101",
        ELIGIBLE: "true",
        EVAL_STATUS: "eligible",
        ROUND: "1",
        MAX_ROUNDS: "3",
        MARKER: `<!-- automation-unblock-pull-request:v1 sha=${OLD_SHA} attempt=1 -->`,
        OLD_HEAD_SHA: OLD_SHA,
        PATCH_NAME: "fix.patch",
        PUSHED: "false",
        SKIPPED_IN_MERGE_QUEUE: "true",
        COMMENT_PAYLOAD: commentPayload,
        COMMENT_OUT: path.join(tmpDir, "comment.md"),
        SUMMARY_PAYLOAD: summaryPayload,
      },
    });
    assert.equal(stageOutputs["unblock-status"], "skipped");
    assert.equal(stageOutputs["should-post"], "false");
    assert.equal(stageOutputs["escalation-label"], "");
    assert.equal(stageOutputs["push-failure-marker"], "");
    assert.match(stageOutputs["unblock-summary"], /merge queue/u);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const rearm = async ({ prNumber, enabled, method, graphql }) => {
    const { core, ...recorded } = recordingCore();
    await dispatchAutomationScript("unblock:rearm-automerge", {
      github: { graphql },
      context: CONTEXT,
      core,
      env: {
        PR_NUMBER: String(prNumber),
        PR_NODE_ID: `PR_kwDO${prNumber}`,
        AUTO_MERGE_ENABLED: enabled,
        AUTO_MERGE_METHOD: method,
        NEW_HEAD_SHA: NEW_SHA,
      },
    });
    return recorded;
  };

  for (const method of ["SQUASH", "MERGE", "REBASE"]) {
    const gqlCalls = [];
    const { outputs } = await rearm({
      prNumber: 102,
      enabled: "true",
      method,
      graphql: async (_query, variables) => {
        gqlCalls.push(variables);
        return rearmed(variables);
      },
    });
    assert.equal(outputs["auto-merge-rearmed"], "true");
    assert.deepEqual(gqlCalls, [
      {
        pullRequestId: "PR_kwDO102",
        mergeMethod: method,
        expectedHeadOid: NEW_SHA,
      },
    ]);
  }

  let calledWhenDisabled = false;
  const disabled = await rearm({
    prNumber: 103,
    enabled: "false",
    method: "",
    graphql: async () => {
      calledWhenDisabled = true;
      return {};
    },
  });
  assert.equal(calledWhenDisabled, false);
  assert.equal(disabled.outputs["auto-merge-rearmed"], "false");

  const failed = await rearm({
    prNumber: 104,
    enabled: "true",
    method: "MERGE",
    graphql: async () => {
      throw new Error("Resource not accessible by integration");
    },
  });
  assert.equal(failed.outputs["auto-merge-rearmed"], "false");
  assert.equal(failed.warnings.length, 1);
  assert.match(failed.warnings[0], /Resource not accessible by integration/u);
});

test("unblock:deterministic-fix skips queued PRs and re-arms auto-merge after commit while tolerating re-arm failure", async () => {
  const { applyDeterministicDependabotFix } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const tmpDir = makeTemporaryDirectory("unblock-det-automerge-");
  try {
    const writePayload = (name, overrides) => {
      const file = path.join(tmpDir, name);
      fs.writeFileSync(
        file,
        JSON.stringify({
          authorLogin: "dependabot[bot]",
          isCrossRepository: false,
          baseRef: "main",
          headSha: OLD_SHA,
          failingChecks: [{ name: "Check", conclusion: "failure" }],
          unresolvedThreadCount: 0,
          ...overrides,
        }),
        "utf8",
      );
      return file;
    };

    const queued = recordingCore();
    await applyDeterministicDependabotFix({
      github: {},
      context: CONTEXT,
      core: queued.core,
      env: {
        EVAL_PAYLOAD_FILE: writePayload("queued.json", {
          prNumber: 201,
          prNodeId: "PR_kwDO201",
          isInMergeQueue: true,
          autoMergeRequest: { enabled: true, mergeMethod: "SQUASH" },
          headRef: "dependabot/npm/a",
        }),
      },
    });
    assert.equal(queued.outputs["deterministic-fix-outcome"], "skipped");

    const enabledFile = writePayload("enabled.json", {
      prNumber: 202,
      prNodeId: "PR_kwDO202",
      isInMergeQueue: false,
      autoMergeRequest: { enabled: true, mergeMethod: "REBASE" },
      headRef: "dependabot/npm/b",
    });
    const pkgBefore = `${JSON.stringify(
      {
        name: "ci",
        devDependencies: { "@anthropic-ai/claude-code": "2.1.353" },
        allowScripts: { "@anthropic-ai/claude-code@2.1.352": true },
      },
      null,
      2,
    )}\n`;
    const lockText = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/@anthropic-ai/claude-code": { version: "2.1.353" },
      },
    });
    const rearmCalls = [];
    const { core, outputs: appliedOut, warnings } = recordingCore();
    await applyDeterministicDependabotFix({
      github: {
        rest: {
          pulls: {
            listFiles: async () => ({
              data: [
                { filename: "package.json" },
                { filename: "package-lock.json" },
              ],
            }),
          },
          repos: {
            getContent: async ({ path: filePath }) => ({
              data: {
                type: "file",
                encoding: "base64",
                content: b64(
                  filePath === "package.json" ? pkgBefore : lockText,
                ),
              },
            }),
          },
        },
        graphql: async (query, variables) => {
          if (/enablePullRequestAutoMerge/u.test(query)) {
            rearmCalls.push(variables);
            throw new Error("Pull request is in clean status");
          }
          return { createCommitOnBranch: { commit: { oid: NEW_SHA } } };
        },
      },
      context: CONTEXT,
      core,
      env: { EVAL_PAYLOAD_FILE: enabledFile },
    });
    assert.equal(appliedOut["deterministic-fix-outcome"], "applied");
    assert.equal(appliedOut["deterministic-fix-verdict"], "exit-synced");
    assert.equal(appliedOut["deterministic-fix-commit-sha"], NEW_SHA);
    assert.deepEqual(rearmCalls, [
      {
        pullRequestId: "PR_kwDO202",
        mergeMethod: "REBASE",
        expectedHeadOid: NEW_SHA,
      },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /clean status/u);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("unblock-pull-request.yml wires merge-queue-guard and rearm-auto-merge with least-privilege permissions and variable-bound GraphQL", async () => {
  const { ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION, PR_AUTO_MERGE_STATE_QUERY } =
    await import("./automation-unblock-automerge.mjs");

  assert.doesNotMatch(PR_AUTO_MERGE_STATE_QUERY, /\$\{/u);
  assert.doesNotMatch(ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION, /\$\{/u);
  assert.match(
    ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION,
    /\$pullRequestId:\s*ID!,\s*\$mergeMethod:\s*PullRequestMergeMethod!,\s*\$expectedHeadOid:\s*GitObjectID!/u,
  );

  const wf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  );
  const pushJob = wf.jobs["push-unblock"];
  assert.deepEqual(pushJob.permissions, {
    contents: "read",
    "id-token": "write",
  });
  const guardStep = pushJob.steps.find(({ id }) => id === "merge-queue-guard");
  const pushStep = pushJob.steps.find(({ id }) => id === "push");
  const rearmStep = pushJob.steps.find(({ id }) => id === "rearm-auto-merge");
  assert.equal(guardStep?.with?.script, "unblock:snapshot-auto-merge");
  assert.match(
    pushStep?.if || "",
    /steps\.merge-queue-guard\.outputs\.in-merge-queue != 'true'/u,
  );
  assert.equal(rearmStep?.with?.script, "unblock:rearm-automerge");
  assert.match(
    rearmStep?.if || "",
    /steps\.push\.outputs\.pushed == 'true' && steps\.merge-queue-guard\.outputs\.auto-merge-enabled == 'true'/u,
  );

  const publishActionRaw = fs.readFileSync(
    path.join(__dirname, "../actions/publish-unblock-result/action.yml"),
    "utf8",
  );
  const resolveOptsAction = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/resolve-workflow-options/action.yml"),
      "utf8",
    ),
  );
  const declaredResolveOutputs = new Set(
    Object.keys(resolveOptsAction.outputs || {}),
  );
  const usedOptsKeys = [
    ...new Set(
      [
        ...publishActionRaw.matchAll(/steps\.opts\.outputs\.([a-z0-9-]+)/gu),
      ].map((m) => m[1]),
    ),
  ];
  assert.ok(usedOptsKeys.includes("skipped-in-merge-queue"));
  for (const key of usedOptsKeys) {
    assert.ok(
      declaredResolveOutputs.has(key),
      `resolve-workflow-options/action.yml must declare output '${key}' used by publish-unblock-result`,
    );
  }
});

test("unblock:snapshot-auto-merge writes empty state for an invalid PR number and a failed read", async () => {
  const { snapshotUnblockAutoMerge } = await loadEsm(
    "automation-unblock-automerge.mjs",
  );
  const snapshot = async (prNumber) => {
    const calls = [];
    await snapshotUnblockAutoMerge({
      github: {
        graphql: async () => {
          throw new Error("boom");
        },
      },
      context: CONTEXT,
      core: {
        warning: (message) => calls.push(message),
        setOutput: (name, value) => calls.push([name, value]),
      },
      env: { PR_NUMBER: prNumber },
    });
    return calls;
  };
  const empty = [
    ["in-merge-queue", "false"],
    ["pr-node-id", ""],
    ["auto-merge-enabled", "false"],
    ["auto-merge-method", ""],
  ];
  assert.deepEqual(await snapshot("0"), empty);
  assert.deepEqual(await snapshot("x"), empty);
  assert.deepEqual(await snapshot("9".repeat(310)), empty);
  assert.deepEqual(await snapshot("7"), [
    "Could not read live merge-queue/auto-merge state for PR #7: boom",
    ...empty,
  ]);
});
