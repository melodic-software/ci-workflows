import assert from "node:assert/strict";
import test from "node:test";
import {
  type BranchMergeRequest,
  classifyBranchMergeResponse,
  createOctokitBranchMergePort,
  evaluateStaleBaseSyncPlan,
  executeStaleBaseMerge,
  type OctokitReposMergeClient,
  resolveConflictAction,
  resolveStaleBaseSyncMode,
  resolveStaleBaseVerdict,
  StaleBaseMergeError,
} from "./stale-base-merger.ts";

const BASE_SHA = "a".repeat(40);
const MERGED_SHA = "b".repeat(40);

test("resolveStaleBaseSyncMode and resolveConflictAction honor defaults, overrides, and fail closed on invalid values", () => {
  assert.equal(resolveStaleBaseSyncMode(undefined, undefined), "none");
  assert.equal(resolveStaleBaseSyncMode("", "pull_request"), "none");
  assert.equal(resolveStaleBaseSyncMode("", "merge_group"), "merge");
  assert.equal(resolveStaleBaseSyncMode(undefined, "MERGE_GROUP"), "merge");
  assert.equal(resolveStaleBaseSyncMode("none", "merge_group"), "none");
  assert.equal(resolveStaleBaseSyncMode("MERGE", "workflow_run"), "merge");
  assert.throws(
    () => resolveStaleBaseSyncMode("rebase", "merge_group"),
    RangeError,
  );

  assert.equal(resolveConflictAction(undefined), "escalate");
  assert.equal(resolveConflictAction(""), "escalate");
  assert.equal(resolveConflictAction("ESCALATE"), "escalate");
  assert.equal(resolveConflictAction("resolve"), "resolve");
  assert.throws(() => resolveConflictAction("force"), RangeError);
});

test("evaluateStaleBaseSyncPlan handles disabled mode, forks, missing refs, and mergeGroupBaseSha preference", () => {
  const mergeInput = {
    syncMode: "merge",
    conflictAction: "escalate",
    headRef: "feat/x",
    baseRef: "main",
  } as const;
  for (const override of [
    { syncMode: "none" },
    { isCrossRepository: true },
    { headRef: "" },
    { headRef: "main" },
  ] as const) {
    assert.equal(
      evaluateStaleBaseSyncPlan({ ...mergeInput, ...override }).shouldMerge,
      false,
      JSON.stringify(override),
    );
  }

  const queuedPlan = evaluateStaleBaseSyncPlan({
    ...mergeInput,
    isInMergeQueue: true,
  });
  assert.equal(queuedPlan.shouldMerge, false);
  assert.match(queuedPlan.reason, /merge queue/u);

  const shaPlan = evaluateStaleBaseSyncPlan({
    syncMode: "merge",
    conflictAction: "resolve",
    headRef: "feat/queue-fix",
    baseRef: "main",
    mergeGroupBaseSha: BASE_SHA.toUpperCase(),
    prNumber: 42,
    hasAgentWork: false,
  });
  assert.equal(shaPlan.shouldMerge, true);
  assert.equal(shaPlan.targetBranch, "feat/queue-fix");
  assert.equal(shaPlan.sourceRef, BASE_SHA);
  assert.equal(shaPlan.conflictAction, "resolve");
  assert.equal(shaPlan.hasAgentWork, false);
  assert.match(shaPlan.commitMessage, /main \(aaaaaaa\)/u);
  assert.match(shaPlan.commitMessage, /PR #42/u);

  const fallbackPlan = evaluateStaleBaseSyncPlan({
    syncMode: "merge",
    conflictAction: "escalate",
    headRef: "feat/queue-fix",
    baseRef: "main",
    mergeGroupBaseSha: "not-a-sha",
  });
  assert.equal(fallbackPlan.shouldMerge, true);
  assert.equal(fallbackPlan.sourceRef, "main");
  assert.equal(fallbackPlan.hasAgentWork, true);
});

test("classifyBranchMergeResponse maps 201, 204, 409 and rejects missing sha or unexpected status", () => {
  assert.deepEqual(
    classifyBranchMergeResponse({ status: 201, commitSha: MERGED_SHA }),
    { outcome: "merged", commitSha: MERGED_SHA },
  );
  assert.throws(
    () => classifyBranchMergeResponse({ status: 201, commitSha: "" }),
    (err) => err instanceof StaleBaseMergeError && err.status === 201,
  );

  assert.deepEqual(classifyBranchMergeResponse({ status: 204 }), {
    outcome: "already-current",
  });

  assert.deepEqual(
    classifyBranchMergeResponse({ status: 409, message: "Merge conflict" }),
    { outcome: "conflict", message: "Merge conflict" },
  );
  assert.deepEqual(classifyBranchMergeResponse({ status: 409 }), {
    outcome: "conflict",
    message: "Merge conflict when syncing PR branch with base",
  });

  for (const status of [403, 404, 422, 500]) {
    assert.throws(
      () => classifyBranchMergeResponse({ status, message: "boom" }),
      (err) => err instanceof StaleBaseMergeError && err.status === status,
    );
  }
});

test("resolveStaleBaseVerdict enforces escalate vs resolve and exit-no-work when already current without agent work", () => {
  assert.deepEqual(
    resolveStaleBaseVerdict(
      { outcome: "merged", commitSha: MERGED_SHA },
      "escalate",
      false,
    ),
    { action: "exit-synced", commitSha: MERGED_SHA },
  );

  assert.equal(
    resolveStaleBaseVerdict({ outcome: "already-current" }, "escalate", true)
      .action,
    "proceed-to-agent",
  );
  assert.equal(
    resolveStaleBaseVerdict({ outcome: "already-current" }, "escalate", false)
      .action,
    "exit-no-work",
  );

  assert.deepEqual(
    resolveStaleBaseVerdict(
      { outcome: "conflict", message: "conflict in a.ts" },
      "escalate",
      true,
    ),
    { action: "escalate-conflict", message: "conflict in a.ts" },
  );
  assert.equal(
    resolveStaleBaseVerdict(
      { outcome: "conflict", message: "conflict in a.ts" },
      "resolve",
      false,
    ).action,
    "proceed-to-agent",
  );
});

test("executeStaleBaseMerge and createOctokitBranchMergePort handle 201, 204, thrown 409, and non-409 failures", async () => {
  const plan = evaluateStaleBaseSyncPlan({
    syncMode: "merge",
    conflictAction: "escalate",
    headRef: "feat/demo",
    baseRef: "main",
    mergeGroupBaseSha: BASE_SHA,
    prNumber: 12,
  });
  assert.equal(plan.shouldMerge, true);

  const runMerge = (
    merge: OctokitReposMergeClient["merge"],
    activePlan = plan,
  ) =>
    executeStaleBaseMerge({
      plan: activePlan,
      owner: "melodic-software",
      repo: "demo",
      port: createOctokitBranchMergePort({ merge }),
    });

  const requests: BranchMergeRequest[] = [];
  const mergedOut = await runMerge(async (params) => {
    requests.push({
      owner: params.owner,
      repo: params.repo,
      base: params.base,
      head: params.head,
      commitMessage: params.commit_message ?? "",
    });
    return { status: 201, data: { sha: MERGED_SHA } };
  });
  assert.deepEqual(mergedOut, {
    result: { outcome: "merged", commitSha: MERGED_SHA },
    verdict: { action: "exit-synced", commitSha: MERGED_SHA },
  });
  assert.deepEqual(requests, [
    {
      owner: "melodic-software",
      repo: "demo",
      base: "feat/demo",
      head: BASE_SHA,
      commitMessage: plan.commitMessage,
    },
  ]);

  const currentOut = await runMerge(async () => ({ status: 204 }));
  assert.equal(currentOut.result.outcome, "already-current");
  assert.equal(currentOut.verdict.action, "proceed-to-agent");

  const throwConflict = async () => {
    throw Object.assign(new Error("HttpError"), {
      status: 409,
      response: { data: { message: "Merge conflict" } },
    });
  };
  const conflictEscalate = await runMerge(throwConflict);
  assert.deepEqual(conflictEscalate, {
    result: { outcome: "conflict", message: "Merge conflict" },
    verdict: { action: "escalate-conflict", message: "Merge conflict" },
  });

  const conflictResolve = await runMerge(throwConflict, {
    ...plan,
    conflictAction: "resolve",
  });
  assert.equal(conflictResolve.result.outcome, "conflict");
  assert.equal(conflictResolve.verdict.action, "proceed-to-agent");

  const nestedConflict = await runMerge(async () => {
    throw Object.assign(new Error("HttpError"), {
      response: { status: 409, data: { message: "Nested conflict status" } },
    });
  });
  assert.deepEqual(nestedConflict, {
    result: { outcome: "conflict", message: "Nested conflict status" },
    verdict: { action: "escalate-conflict", message: "Nested conflict status" },
  });

  await assert.rejects(
    () =>
      runMerge(async () => {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }),
    (err) => err instanceof StaleBaseMergeError && err.status === 403,
  );

  const networkError = new Error("ECONNRESET");
  await assert.rejects(
    () =>
      runMerge(async () => {
        throw networkError;
      }),
    (err) => err === networkError,
  );
});
