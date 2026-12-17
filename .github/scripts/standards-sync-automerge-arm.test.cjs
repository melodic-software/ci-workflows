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
const workflow = fs.readFileSync(workflowPath, "utf8");
const workflowLines = workflow.split(/\r?\n/u);
const armingStepIndex = workflowLines.findIndex((line) =>
  line.includes("- name: Arm auto-merge on the sync PR"),
);
const armActionDir = path.join(
  __dirname,
  "..",
  "actions",
  "enable-sync-automerge",
);
const armingScript = fs.readFileSync(
  path.join(armActionDir, "arm-automerge.cjs"),
  "utf8",
);
const { enableSyncAutomerge } = require(
  path.join(armActionDir, "arm-automerge.cjs"),
);

test("the arming step runs for any existing sync PR, gated on matrix.automerge", () => {
  const ifLine = workflowLines[armingStepIndex + 1];
  assert.match(ifLine, /pull-request-number != ''/u);
  assert.doesNotMatch(ifLine, /pull-request-operation/u);
  assert.match(ifLine, /matrix\.automerge/u);
});

test("the arming step uses the target-scoped App token, not the caller's default token", () => {
  const block = workflowLines
    .slice(armingStepIndex, armingStepIndex + 13)
    .join("\n");
  assert.match(block, /uses: \$\/\.github\/actions\/enable-sync-automerge/u);
  assert.match(block, /token: \$\{\{ steps\.token\.outputs\.token \}\}/u);
});

test("the arming history is read from filtered nodes, never totalCount", () => {
  assert.match(armingScript, /timelineItems\(first: 1, itemTypes: \[/u);
  assert.match(armingScript, /timelineItems\.nodes\.length/u);
  assert.doesNotMatch(
    armingScript,
    /timelineItems\([^)]*\)\s*\{\s*totalCount|timelineItems\.totalCount/u,
  );
});

test("the arming history covers every merge method's enabled event", () => {
  for (const eventType of [
    "AUTO_MERGE_ENABLED_EVENT",
    "AUTO_SQUASH_ENABLED_EVENT",
    "AUTO_REBASE_ENABLED_EVENT",
  ]) {
    assert.ok(
      armingScript.includes(eventType),
      `${eventType} must be probed; the merge method decides which one GitHub records`,
    );
  }
});

function mutationCalls(graphqlCalls) {
  return graphqlCalls.filter((call) =>
    /enablePullRequestAutoMerge/u.test(call.query),
  );
}

function disarmCalls(graphqlCalls) {
  return graphqlCalls.filter((call) =>
    /disablePullRequestAutoMerge/u.test(call.query),
  );
}

const armed = { autoMergeRequest: { enabledAt: "2026-07-22T00:00:00Z" } };

async function runArming({
  owner = "melodic-software",
  repo = "dotfiles",
  prNumber = 42,
  nodeId = "PR_kwFoo",
  operation = "none",
  headSha = "1111111111111111111111111111111111111111",
  headRefOids = [headSha],
  pullRequest = {},
  pullStates,
  missingPullRequest = false,
  graphqlError,
  armErrors = [],
  directMergeWhenBlocked = false,
  directMergeWaitSeconds = 0,
  directMergePollSeconds = 0,
  mergeError,
} = {}) {
  const keys = [
    "OWNER",
    "REPO",
    "PR_NUMBER",
    "OPERATION",
    "HEAD_SHA",
    "HEAD_RETRY_SECONDS",
    "DIRECT_MERGE_WHEN_BLOCKED",
    "DIRECT_MERGE_WAIT_SECONDS",
    "DIRECT_MERGE_POLL_SECONDS",
  ];
  const originalValues = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, {
    OWNER: owner,
    REPO: repo,
    PR_NUMBER: String(prNumber),
    OPERATION: operation,
    HEAD_SHA: headSha,
    HEAD_RETRY_SECONDS: "0",
    DIRECT_MERGE_WHEN_BLOCKED: directMergeWhenBlocked ? "true" : "false",
    DIRECT_MERGE_WAIT_SECONDS: String(directMergeWaitSeconds),
    DIRECT_MERGE_POLL_SECONDS: String(directMergePollSeconds),
  });
  let reads = 0;
  let arms = 0;
  const graphqlCalls = [];
  const mergeCalls = [];
  const warnings = [];
  const infos = [];
  const failures = [];
  const outputs = {};
  try {
    const github = {
      rest: {
        pulls: {
          merge: async (params) => {
            mergeCalls.push(params);
            if (mergeError) throw mergeError;
            return { data: { merged: true } };
          },
        },
      },
      graphql: async (query, variables) => {
        graphqlCalls.push({ query, variables });
        if (/disablePullRequestAutoMerge/u.test(query)) {
          return {
            disablePullRequestAutoMerge: { pullRequest: { id: nodeId } },
          };
        }
        if (/enablePullRequestAutoMerge/u.test(query)) {
          const armError = armErrors[arms];
          arms += 1;
          if (armError) throw armError;
          if (graphqlError) throw graphqlError;
          return {
            enablePullRequestAutoMerge: {
              pullRequest: {
                autoMergeRequest: { enabledAt: "2026-07-22T00:00:00Z" },
              },
            },
          };
        }
        assert.equal(variables.owner, owner);
        assert.equal(variables.repo, repo);
        assert.equal(variables.number, prNumber);
        if (missingPullRequest) return { repository: { pullRequest: null } };
        const readIndex = reads;
        reads += 1;
        const headRefOid =
          headRefOids[Math.min(readIndex, headRefOids.length - 1)];
        const stateSnapshot = pullStates
          ? pullStates[Math.min(readIndex, pullStates.length - 1)]
          : pullRequest;
        return {
          repository: {
            pullRequest: {
              id: nodeId,
              state: stateSnapshot.state ?? "OPEN",
              mergeStateStatus: stateSnapshot.mergeStateStatus ?? "UNKNOWN",
              headRefOid: stateSnapshot.headRefOid ?? headRefOid,
              autoMergeRequest:
                stateSnapshot.autoMergeRequest ??
                pullRequest.autoMergeRequest ??
                null,
              commits: stateSnapshot.rollupState
                ? {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            state: stateSnapshot.rollupState,
                          },
                        },
                      },
                    ],
                  }
                : undefined,
              timelineItems: {
                totalCount: 4,
                nodes: pullRequest.wasEverArmed
                  ? [{ __typename: "AutoSquashEnabledEvent" }]
                  : [],
              },
            },
          },
        };
      },
    };
    const core = {
      info: (message) => infos.push(message),
      warning: (message) => warnings.push(message),
      setFailed: (message) => failures.push(message),
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    };
    await enableSyncAutomerge({
      github,
      core,
      env: process.env,
      sleep: async () => {},
    });
    return { graphqlCalls, mergeCalls, warnings, infos, failures, outputs };
  } finally {
    for (const key of keys) {
      if (originalValues[key] === undefined) delete process.env[key];
      else process.env[key] = originalValues[key];
    }
  }
}

test("arms auto-merge with the target PR's node id and squash merge method", async () => {
  const { graphqlCalls, infos, warnings, outputs } = await runArming();
  const mutation = graphqlCalls.at(-1);
  assert.equal(mutation.variables.pullRequestId, "PR_kwFoo");
  assert.match(mutation.query, /mergeMethod: SQUASH/u);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.ok(infos.some((message) => message.includes("Armed auto-merge")));
});

const newHead = "2222222222222222222222222222222222222222";

test("the workflow hands the arming step the PR operation and head sha", () => {
  const block = workflowLines
    .slice(armingStepIndex, armingStepIndex + 13)
    .join("\n");
  assert.match(
    block,
    /operation: \$\{\{ steps\.cpr\.outputs\.pull-request-operation \}\}/u,
  );
  assert.match(
    block,
    /head-sha: \$\{\{ steps\.cpr\.outputs\.pull-request-head-sha \}\}/u,
  );
});

test("a newly created PR is armed at the head the sync pushed", async () => {
  const { graphqlCalls } = await runArming({
    operation: "created",
    headSha: newHead,
  });
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  const [mutation] = mutationCalls(graphqlCalls);
  assert.equal(mutation.variables.expectedHeadOid, newHead);
});

test("a currently armed PR with an unchanged head is left alone", async () => {
  const { graphqlCalls, infos, warnings, outputs } = await runArming({
    pullRequest: armed,
  });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.ok(infos.some((message) => message.includes("already armed")));
});

test("a disarmed PR with an unchanged head is not re-armed", async () => {
  const { graphqlCalls, warnings, outputs } = await runArming({
    pullRequest: { wasEverArmed: true },
  });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "false");
});

test("an armed PR whose head the sync replaced is disarmed, then re-armed at the new head", async () => {
  const { graphqlCalls, warnings } = await runArming({
    operation: "updated",
    headSha: newHead,
    pullRequest: { ...armed, wasEverArmed: true },
  });
  assert.equal(warnings.length, 0);
  const disarmIndex = graphqlCalls.findIndex((call) =>
    /disablePullRequestAutoMerge/u.test(call.query),
  );
  const armIndex = graphqlCalls.findIndex((call) =>
    /enablePullRequestAutoMerge/u.test(call.query),
  );
  assert.notEqual(disarmIndex, -1, "the stale arm must be dropped");
  assert.ok(disarmIndex < armIndex, "disarm must precede the re-arm");
  assert.equal(graphqlCalls[armIndex].variables.expectedHeadOid, newHead);
});

test("a disarmed PR whose head the sync replaced is re-armed at the new head", async () => {
  const { graphqlCalls } = await runArming({
    operation: "updated",
    headSha: newHead,
    pullRequest: { wasEverArmed: true },
  });
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  const [mutation] = mutationCalls(graphqlCalls);
  assert.equal(mutation.variables.expectedHeadOid, newHead);
});

test("a failed re-arm after this run disarmed the PR fails the step", async () => {
  const { graphqlCalls, warnings, failures } = await runArming({
    operation: "updated",
    headSha: newHead,
    pullRequest: armed,
    graphqlError: new Error("Head sha did not match"),
  });
  assert.equal(disarmCalls(graphqlCalls).length, 1);
  assert.equal(warnings.length, 0);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /melodic-software\/dotfiles#42/u);
  assert.match(failures[0], /arm auto-merge failed\.$/u);
  assert.doesNotMatch(failures[0], /Head sha did not match/u);
});

test("a failed first arm of a never-armed PR only warns", async () => {
  const { warnings, failures } = await runArming({
    operation: "updated",
    headSha: newHead,
    graphqlError: new Error("Pull request is in clean status"),
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 1);
});

test("a PR with no reported head oid warns and never arms or disarms", async () => {
  const { graphqlCalls, warnings } = await runArming({
    operation: "updated",
    headSha: newHead,
    headRefOids: [null],
    pullRequest: armed,
  });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /No head oid/u);
});

const headMismatchError = () =>
  new Error(
    "Request failed due to following response errors:\n - Failed to add PR #2191: expected head oid does not match the current head oid",
  );
const foreignHead = "3333333333333333333333333333333333333333";
const laterHead = "4444444444444444444444444444444444444444";

test("a PR whose reported head is not the sync's commit is armed at the reported head", async () => {
  const { graphqlCalls, failures, warnings } = await runArming({
    operation: "updated",
    headSha: newHead,
    headRefOids: [foreignHead],
    pullRequest: armed,
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(disarmCalls(graphqlCalls).length, 1);
  const mutations = mutationCalls(graphqlCalls);
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].variables.expectedHeadOid, foreignHead);
});

test("a head-oid mismatch re-reads the head once and re-arms at the new head", async () => {
  const { graphqlCalls, failures, warnings, infos } = await runArming({
    operation: "updated",
    headSha: newHead,
    headRefOids: [newHead, laterHead],
    pullRequest: armed,
    armErrors: [headMismatchError()],
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(disarmCalls(graphqlCalls).length, 1, "disarm happens once");
  const mutations = mutationCalls(graphqlCalls);
  assert.deepEqual(
    mutations.map((call) => call.variables.expectedHeadOid),
    [newHead, laterHead],
  );
  assert.ok(infos.some((message) => message.includes(`at ${laterHead}`)));
});

test("a second head-oid mismatch after this run disarmed the PR fails the step", async () => {
  const { graphqlCalls, failures } = await runArming({
    operation: "updated",
    headSha: newHead,
    headRefOids: [newHead, laterHead],
    pullRequest: armed,
    armErrors: [headMismatchError(), headMismatchError()],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 2, "exactly one retry");
  assert.equal(failures.length, 1);
  assert.match(failures[0], /could not re-arm/u);
  assert.doesNotMatch(failures[0], /expected head oid|#2191/u);
});

test("a second head-oid mismatch on a never-armed PR only warns", async () => {
  const { graphqlCalls, failures, warnings } = await runArming({
    operation: "created",
    headSha: newHead,
    headRefOids: [newHead, laterHead],
    armErrors: [headMismatchError(), headMismatchError()],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 2);
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not arm auto-merge/u);
});

test("any other arm error is not retried", async () => {
  const { graphqlCalls, failures } = await runArming({
    operation: "updated",
    headSha: newHead,
    pullRequest: armed,
    armErrors: [new Error("Head sha did not match")],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 1);
  assert.equal(failures.length, 1);
});

test("dry runs and real syncs never share a concurrency slot", () => {
  const block =
    /^concurrency:\n {2}group: (?<group>.+)\n {2}cancel-in-progress: false$/mu.exec(
      workflow,
    );
  assert.ok(
    block,
    "top-level concurrency with cancel-in-progress: false must exist",
  );
  assert.match(block.groups.group, /inputs\.dry-run/u);
});

test("an unreadable pull request warns and does not attempt the mutation", async () => {
  const { graphqlCalls, warnings } = await runArming({
    missingPullRequest: true,
  });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not read/u);
});

test("a rejected mutation (e.g. clean-status) is logged and swallowed, not thrown", async () => {
  const { warnings, outputs } = await runArming({
    graphqlError: new Error("Pull request is in clean status"),
  });
  assert.equal(warnings.length, 1);
  assert.equal(outputs.armed, "false");
  assert.match(warnings[0], /Could not arm auto-merge/u);
  assert.doesNotMatch(warnings[0], /clean status/u);
});

test("an unrelated mutation failure is also swallowed rather than failing the run", async () => {
  const { warnings } = await runArming({
    graphqlError: new Error("some other transient GraphQL error"),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not arm auto-merge/u);
});

test("the workflow enables direct-merge-when-blocked only for azure-iac", () => {
  const block = workflowLines
    .slice(armingStepIndex, armingStepIndex + 14)
    .join("\n");
  assert.match(
    block,
    /direct-merge-when-blocked: \$\{\{ matrix\.repo == 'melodic-software\/azure-iac' \}\}/u,
  );
});

test("direct-merge-when-blocked merges an already-armed BLOCKED PR with green checks immediately", async () => {
  const { mergeCalls, outputs, failures, warnings } = await runArming({
    repo: "azure-iac",
    prNumber: 325,
    operation: "none",
    directMergeWhenBlocked: true,
    pullRequest: {
      ...armed,
      mergeStateStatus: "BLOCKED",
      rollupState: "SUCCESS",
    },
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(outputs.merged, "true");
  assert.deepEqual(mergeCalls, [
    {
      owner: "melodic-software",
      repo: "azure-iac",
      pull_number: 325,
      merge_method: "squash",
      sha: "1111111111111111111111111111111111111111",
    },
  ]);
});

test("direct-merge-when-blocked waits across PENDING checks and merges once SUCCESS + BLOCKED", async () => {
  const { mergeCalls, outputs, failures } = await runArming({
    repo: "azure-iac",
    prNumber: 326,
    operation: "created",
    headSha: newHead,
    directMergeWhenBlocked: true,
    directMergeWaitSeconds: 5,
    directMergePollSeconds: 0,
    pullStates: [
      {
        headRefOid: newHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "PENDING",
      },
      {
        headRefOid: newHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "PENDING",
      },
      {
        headRefOid: newHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "SUCCESS",
      },
    ],
  });
  assert.equal(failures.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(outputs.merged, "true");
  assert.equal(mergeCalls.length, 1);
  assert.equal(mergeCalls[0].sha, newHead);
});

test("direct-merge-when-blocked stops on FAILURE rollup without attempting merge", async () => {
  const { mergeCalls, outputs, failures } = await runArming({
    repo: "azure-iac",
    prNumber: 327,
    operation: "created",
    headSha: newHead,
    directMergeWhenBlocked: true,
    directMergeWaitSeconds: 5,
    pullStates: [
      {
        headRefOid: newHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "PENDING",
      },
      {
        headRefOid: newHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "FAILURE",
      },
    ],
  });
  assert.equal(failures.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 0);
});

test("direct-merge-when-blocked never merges if the head moved while waiting", async () => {
  const { mergeCalls, outputs, failures } = await runArming({
    repo: "azure-iac",
    prNumber: 328,
    operation: "created",
    headSha: newHead,
    directMergeWhenBlocked: true,
    directMergeWaitSeconds: 5,
    pullStates: [
      {
        headRefOid: newHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "PENDING",
      },
      {
        headRefOid: laterHead,
        mergeStateStatus: "BLOCKED",
        rollupState: "SUCCESS",
      },
    ],
  });
  assert.equal(failures.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 0);
});

test("a refused direct merge logs quietly without failing the arming step", async () => {
  const { mergeCalls, outputs, failures, infos } = await runArming({
    repo: "azure-iac",
    prNumber: 329,
    operation: "none",
    directMergeWhenBlocked: true,
    pullRequest: {
      ...armed,
      mergeStateStatus: "BLOCKED",
      rollupState: "SUCCESS",
    },
    mergeError: Object.assign(new Error("secret target path details"), {
      status: 405,
    }),
  });
  assert.equal(failures.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(outputs.merged, "false");
  assert.equal(mergeCalls.length, 1);
  assert.ok(infos.some((m) => m.includes("Direct squash merge skipped")));
  assert.ok(infos.every((m) => !m.includes("secret target path details")));
});
