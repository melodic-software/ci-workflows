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

test("unblock:sync-stale-base skips merge cleanly when live isInMergeQueue is true", async () => {
  const { syncStaleBaseBranch } = await loadEsm("automation-unblock-ops.mjs");
  let mergeCalled = false;
  let rearmCalled = false;
  const outputs = {};
  const infoMessages = [];
  const plan = {
    shouldMerge: true,
    targetBranch: "feat/queued",
    sourceRef: BASE_SHA,
    commitMessage: "chore(unblock): merge main into feat/queued for PR #77",
    conflictAction: "escalate",
    hasAgentWork: true,
  };

  await syncStaleBaseBranch({
    github: {
      graphql: async (query, variables) => {
        if (/enablePullRequestAutoMerge/u.test(query)) {
          rearmCalled = true;
          return {};
        }
        assert.match(query, /\bisInMergeQueue\b/u);
        assert.deepEqual(variables, {
          owner: "acme",
          repo: "demo",
          number: 77,
        });
        return {
          repository: {
            pullRequest: {
              id: "PR_kwDO77",
              isInMergeQueue: true,
              autoMergeRequest: { mergeMethod: "SQUASH" },
            },
          },
        };
      },
      rest: {
        repos: {
          merge: async () => {
            mergeCalled = true;
            return { status: 201, data: { sha: NEW_SHA } };
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info: (msg) => infoMessages.push(msg),
      warning() {},
      setOutput: (k, v) => {
        outputs[k] = String(v);
      },
    },
    env: {
      PR_NUMBER: "77",
      STALE_BASE_PLAN_JSON: JSON.stringify(plan),
    },
  });

  assert.equal(mergeCalled, false);
  assert.equal(rearmCalled, false);
  assert.equal(outputs["stale-base-outcome"], "skipped");
  assert.equal(outputs["stale-base-verdict"], "exit-no-work");
  assert.equal(outputs["stale-base-commit-sha"], "");
  assert.match(outputs["stale-base-message"], /merge queue/u);
  assert.ok(infoMessages.some((m) => /merge queue/u.test(m)));
});

test("unblock:sync-stale-base re-arms enablePullRequestAutoMerge with exact prior mergeMethod across SQUASH, MERGE, and REBASE", async () => {
  const { syncStaleBaseBranch } = await loadEsm("automation-unblock-ops.mjs");
  const plan = {
    shouldMerge: true,
    targetBranch: "feat/automerge",
    sourceRef: BASE_SHA,
    commitMessage: "chore(unblock): merge main into feat/automerge for PR #88",
    conflictAction: "escalate",
    hasAgentWork: true,
  };

  for (const method of ["SQUASH", "MERGE", "REBASE"]) {
    const rearmCalls = [];
    const outputs = {};
    await syncStaleBaseBranch({
      github: {
        graphql: async (query, variables) => {
          if (/enablePullRequestAutoMerge/u.test(query)) {
            rearmCalls.push({ query, variables });
            return {
              enablePullRequestAutoMerge: {
                pullRequest: {
                  id: variables.pullRequestId,
                  autoMergeRequest: {
                    enabledAt: "2026-12-21T15:00:00Z",
                    mergeMethod: variables.mergeMethod,
                  },
                },
              },
            };
          }
          return {
            repository: {
              pullRequest: {
                id: "PR_kwDO88",
                isInMergeQueue: false,
                autoMergeRequest: { mergeMethod: method },
              },
            },
          };
        },
        rest: {
          repos: {
            merge: async () => ({ status: 201, data: { sha: NEW_SHA } }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        warning() {},
        setOutput: (k, v) => {
          outputs[k] = String(v);
        },
      },
      env: {
        PR_NUMBER: "88",
        STALE_BASE_PLAN_JSON: JSON.stringify(plan),
      },
    });

    assert.equal(outputs["stale-base-outcome"], "merged");
    assert.equal(outputs["stale-base-verdict"], "exit-synced");
    assert.equal(outputs["stale-base-commit-sha"], NEW_SHA);
    assert.equal(rearmCalls.length, 1);
    assert.deepEqual(rearmCalls[0].variables, {
      pullRequestId: "PR_kwDO88",
      mergeMethod: method,
      expectedHeadOid: NEW_SHA,
    });
  }
});

test("unblock:sync-stale-base does NOT enable auto-merge when autoMergeRequest was null before push", async () => {
  const { syncStaleBaseBranch } = await loadEsm("automation-unblock-ops.mjs");
  let rearmCalled = false;
  const outputs = {};
  const plan = {
    shouldMerge: true,
    targetBranch: "feat/no-automerge",
    sourceRef: BASE_SHA,
    commitMessage: "chore(unblock): merge main into feat/no-automerge",
    conflictAction: "escalate",
    hasAgentWork: true,
  };

  await syncStaleBaseBranch({
    github: {
      graphql: async (query) => {
        if (/enablePullRequestAutoMerge/u.test(query)) {
          rearmCalled = true;
          return {};
        }
        return {
          repository: {
            pullRequest: {
              id: "PR_kwDO89",
              isInMergeQueue: false,
              autoMergeRequest: null,
            },
          },
        };
      },
      rest: {
        repos: {
          merge: async () => ({ status: 201, data: { sha: NEW_SHA } }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
      warning() {},
      setOutput: (k, v) => {
        outputs[k] = String(v);
      },
    },
    env: {
      PR_NUMBER: "89",
      STALE_BASE_PLAN_JSON: JSON.stringify(plan),
    },
  });

  assert.equal(outputs["stale-base-outcome"], "merged");
  assert.equal(outputs["stale-base-verdict"], "exit-synced");
  assert.equal(rearmCalled, false);
});

test("unblock:sync-stale-base logs a clear warning on re-arm failure without failing or discarding the pushed commit", async () => {
  const { syncStaleBaseBranch } = await loadEsm("automation-unblock-ops.mjs");
  const warnings = [];
  const outputs = {};
  const plan = {
    shouldMerge: true,
    targetBranch: "feat/rearm-fail",
    sourceRef: BASE_SHA,
    commitMessage: "chore(unblock): merge main into feat/rearm-fail",
    conflictAction: "escalate",
    hasAgentWork: true,
  };

  await syncStaleBaseBranch({
    github: {
      graphql: async (query) => {
        if (/enablePullRequestAutoMerge/u.test(query)) {
          throw new Error(
            "Pull request auto merge is disabled by branch protection",
          );
        }
        return {
          repository: {
            pullRequest: {
              id: "PR_kwDO90",
              isInMergeQueue: false,
              autoMergeRequest: { mergeMethod: "SQUASH" },
            },
          },
        };
      },
      rest: {
        repos: {
          merge: async () => ({ status: 201, data: { sha: NEW_SHA } }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
      warning: (msg) => warnings.push(msg),
      setOutput: (k, v) => {
        outputs[k] = String(v);
      },
    },
    env: {
      PR_NUMBER: "90",
      STALE_BASE_PLAN_JSON: JSON.stringify(plan),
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

  const queuedOutputs = {};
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
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
      warning() {},
      setOutput: (k, v) => {
        queuedOutputs[k] = String(v);
      },
    },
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
      context: { repo: { owner: "acme", repo: "demo" } },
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

  for (const method of ["SQUASH", "MERGE", "REBASE"]) {
    const gqlCalls = [];
    const rearmOutputs = {};
    await dispatchAutomationScript("unblock:rearm-automerge", {
      github: {
        graphql: async (query, variables) => {
          gqlCalls.push({ query, variables });
          return {
            enablePullRequestAutoMerge: {
              pullRequest: {
                id: variables.pullRequestId,
                autoMergeRequest: {
                  enabledAt: "2026-12-21T15:01:00Z",
                  mergeMethod: variables.mergeMethod,
                },
              },
            },
          };
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        warning() {},
        setOutput: (k, v) => {
          rearmOutputs[k] = String(v);
        },
      },
      env: {
        PR_NUMBER: "102",
        PR_NODE_ID: "PR_kwDO102",
        AUTO_MERGE_ENABLED: "true",
        AUTO_MERGE_METHOD: method,
        NEW_HEAD_SHA: NEW_SHA,
      },
    });
    assert.equal(rearmOutputs["auto-merge-rearmed"], "true");
    assert.equal(gqlCalls.length, 1);
    assert.deepEqual(gqlCalls[0].variables, {
      pullRequestId: "PR_kwDO102",
      mergeMethod: method,
      expectedHeadOid: NEW_SHA,
    });
  }

  let calledWhenDisabled = false;
  const disabledOutputs = {};
  await dispatchAutomationScript("unblock:rearm-automerge", {
    github: {
      graphql: async () => {
        calledWhenDisabled = true;
        return {};
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
      warning() {},
      setOutput: (k, v) => {
        disabledOutputs[k] = String(v);
      },
    },
    env: {
      PR_NUMBER: "103",
      PR_NODE_ID: "PR_kwDO103",
      AUTO_MERGE_ENABLED: "false",
      AUTO_MERGE_METHOD: "",
      NEW_HEAD_SHA: NEW_SHA,
    },
  });
  assert.equal(calledWhenDisabled, false);
  assert.equal(disabledOutputs["auto-merge-rearmed"], "false");

  const rearmWarnings = [];
  const failedOutputs = {};
  await dispatchAutomationScript("unblock:rearm-automerge", {
    github: {
      graphql: async () => {
        throw new Error("Resource not accessible by integration");
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
      warning: (msg) => rearmWarnings.push(msg),
      setOutput: (k, v) => {
        failedOutputs[k] = String(v);
      },
    },
    env: {
      PR_NUMBER: "104",
      PR_NODE_ID: "PR_kwDO104",
      AUTO_MERGE_ENABLED: "true",
      AUTO_MERGE_METHOD: "MERGE",
      NEW_HEAD_SHA: NEW_SHA,
    },
  });
  assert.equal(failedOutputs["auto-merge-rearmed"], "false");
  assert.equal(rearmWarnings.length, 1);
  assert.match(rearmWarnings[0], /Resource not accessible by integration/u);
});

test("unblock:deterministic-fix skips queued PRs and re-arms auto-merge after commit while tolerating re-arm failure", async () => {
  const { applyDeterministicDependabotFix } = await loadEsm(
    "automation-unblock-ops.mjs",
  );
  const tmpDir = makeTemporaryDirectory("unblock-det-automerge-");
  try {
    const queuedFile = path.join(tmpDir, "queued.json");
    fs.writeFileSync(
      queuedFile,
      JSON.stringify({
        prNumber: 201,
        prNodeId: "PR_kwDO201",
        authorLogin: "dependabot[bot]",
        isCrossRepository: false,
        isInMergeQueue: true,
        autoMergeRequest: { enabled: true, mergeMethod: "SQUASH" },
        headRef: "dependabot/npm/a",
        baseRef: "main",
        headSha: OLD_SHA,
        failingChecks: [{ name: "Check", conclusion: "failure" }],
        unresolvedThreadCount: 0,
      }),
      "utf8",
    );
    const queuedOut = {};
    await applyDeterministicDependabotFix({
      github: {},
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        warning() {},
        setOutput: (k, v) => {
          queuedOut[k] = String(v);
        },
      },
      env: { EVAL_PAYLOAD_FILE: queuedFile },
    });
    assert.equal(queuedOut["deterministic-fix-outcome"], "skipped");

    const enabledFile = path.join(tmpDir, "enabled.json");
    fs.writeFileSync(
      enabledFile,
      JSON.stringify({
        prNumber: 202,
        prNodeId: "PR_kwDO202",
        authorLogin: "dependabot[bot]",
        isCrossRepository: false,
        isInMergeQueue: false,
        autoMergeRequest: { enabled: true, mergeMethod: "REBASE" },
        headRef: "dependabot/npm/b",
        baseRef: "main",
        headSha: OLD_SHA,
        failingChecks: [{ name: "Check", conclusion: "failure" }],
        unresolvedThreadCount: 0,
      }),
      "utf8",
    );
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
    const warnings = [];
    const appliedOut = {};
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
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        info() {},
        warning: (msg) => warnings.push(msg),
        setOutput: (k, v) => {
          appliedOut[k] = String(v);
        },
      },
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
    await loadEsm("automation-unblock-automerge.mjs");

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
      context: { repo: { owner: "acme", repo: "demo" } },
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
