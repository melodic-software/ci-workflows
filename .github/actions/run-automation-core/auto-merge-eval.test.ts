import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

test("evaluate-auto-merge normalizes GraphQL pullRequest payloads for arm, enqueue, merge, and blocks", async () => {
  const headSha = "b".repeat(40);
  const makeGraphQlPr = (overrides: Record<string, unknown> = {}) => ({
    id: "PR_gql_1",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    headRefOid: headSha,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    isInMergeQueue: false,
    mergeQueue: null,
    headRepository: { nameWithOwner: "melodic-software/ci-workflows" },
    baseRepository: { nameWithOwner: "melodic-software/ci-workflows" },
    autoMergeRequest: null,
    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviewThreads: {
      totalCount: 0,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [],
    },
    ...overrides,
  });

  const armRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({ mergeStateStatus: "BLOCKED" }),
    },
  });
  assert.equal(armRes.outputs["should-enable"], "true");
  assert.equal(armRes.outputs["should-enqueue"], "false");
  assert.equal(armRes.outputs["should-merge"], "false");
  assert.deepEqual(JSON.parse(armRes.outputs["mutation-input-json"] ?? "{}"), {
    pullRequestId: "PR_gql_1",
    expectedHeadOid: headSha,
  });

  const enqueueRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({
        mergeStateStatus: "CLEAN",
        mergeQueue: { id: "MQ_1" },
      }),
    },
  });
  assert.equal(enqueueRes.outputs["should-enable"], "false");
  assert.equal(enqueueRes.outputs["should-enqueue"], "true");
  assert.equal(enqueueRes.outputs["should-merge"], "false");
  assert.deepEqual(
    JSON.parse(enqueueRes.outputs["mutation-input-json"] ?? "{}"),
    { pullRequestId: "PR_gql_1", expectedHeadOid: headSha },
  );

  const mergeRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({ mergeStateStatus: "CLEAN" }),
    },
  });
  assert.equal(mergeRes.outputs["should-enable"], "false");
  assert.equal(mergeRes.outputs["should-enqueue"], "false");
  assert.equal(mergeRes.outputs["should-merge"], "true");
  assert.deepEqual(
    JSON.parse(mergeRes.outputs["mutation-input-json"] ?? "{}"),
    { pullRequestId: "PR_gql_1", expectedHeadOid: headSha },
  );

  const dequeueRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({
        mergeStateStatus: "BLOCKED",
        isInMergeQueue: true,
        mergeQueue: { id: "MQ_1" },
        reviewThreads: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ isResolved: false }],
        },
      }),
    },
  });
  assert.equal(dequeueRes.outputs["should-dequeue"], "true");
  assert.equal(dequeueRes.outputs["should-enable"], "false");
  assert.deepEqual(
    JSON.parse(dequeueRes.outputs["mutation-input-json"] ?? "{}"),
    { pullRequestId: "PR_gql_1" },
  );

  const disarmRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: false,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({
        autoMergeRequest: { enabledAt: "2026-12-15T00:00:00Z" },
      }),
    },
  });
  assert.equal(disarmRes.outputs["should-disable"], "true");
  assert.deepEqual(
    JSON.parse(disarmRes.outputs["mutation-input-json"] ?? "{}"),
    { pullRequestId: "PR_gql_1" },
  );

  const truncatedRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({
        autoMergeRequest: { enabledAt: "2026-12-15T00:00:00Z" },
        reviewThreads: {
          totalCount: 2,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ isResolved: true }],
        },
      }),
    },
  });
  assert.equal(truncatedRes.outputs["should-disable"], "true");
  assert.match(truncatedRes.outputs["auto-merge-reason"] ?? "", /truncated/u);

  const shaMismatchRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({
        headRefOid: "d".repeat(40),
        autoMergeRequest: { enabledAt: "2026-12-15T00:00:00Z" },
      }),
    },
  });
  assert.equal(shaMismatchRes.outputs["should-disable"], "true");
  assert.match(
    shaMismatchRes.outputs["auto-merge-reason"] ?? "",
    /headRefOid/u,
  );

  const forkRes = await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest: makeGraphQlPr({
        isCrossRepository: true,
        headRepository: { nameWithOwner: "contributor/ci-workflows" },
      }),
    },
  });
  assert.equal(forkRes.outputs["should-enable"], "false");
  assert.match(forkRes.outputs["auto-merge-reason"] ?? "", /fork/u);
});

test("evaluate-auto-merge never dequeues or disarms queued clean PRs on transient state, disabled merge, or stale head SHA", async () => {
  const headSha = "e".repeat(40);
  const newerSha = "f".repeat(40);
  const makeQueuedPr = (overrides: Record<string, unknown> = {}) => ({
    id: "PR_mq_1",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    headRefOid: headSha,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isInMergeQueue: true,
    mergeQueue: { id: "MQ_1" },
    headRepository: { nameWithOwner: "melodic-software/ci-workflows" },
    baseRepository: { nameWithOwner: "melodic-software/ci-workflows" },
    autoMergeRequest: { enabledAt: "2026-12-21T00:00:00Z" },
    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviewThreads: {
      totalCount: 0,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [],
    },
    ...overrides,
  });

  const keepQueuedCases: readonly {
    readonly name: string;
    readonly payload: Record<string, unknown>;
  }[] = [
    {
      name: "transient UNKNOWN mergeability while queued",
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: makeQueuedPr({
          mergeable: "UNKNOWN",
          mergeStateStatus: "UNKNOWN",
        }),
      },
    },
    {
      name: "pending check while queued",
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: makeQueuedPr({
          checks: [{ name: "CI Status", state: "PENDING" }],
        }),
      },
    },
    {
      name: "mergeEnabled false on clean queued PR without hold or failing check",
      payload: {
        mergeEnabled: false,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: makeQueuedPr(),
      },
    },
    {
      name: "pipelineOutcome fail without hold label, verifyHold, conflict, or failing check",
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "fail",
        verifyHold: false,
        headSha,
        pullRequest: makeQueuedPr(),
      },
    },
    {
      name: "stale workflow run on superseded head SHA even with hold label or failed check",
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "fail",
        verifyHold: true,
        headSha,
        pullRequest: makeQueuedPr({
          headRefOid: newerSha,
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "needs-human" }],
          },
          checks: [{ name: "CI Status", state: "FAILURE" }],
        }),
      },
    },
  ];

  for (const item of keepQueuedCases) {
    const res = await executeCommandAsync({
      command: "evaluate-auto-merge",
      workspaceDir: process.cwd(),
      payload: item.payload,
    });
    assert.equal(res.outputs["should-dequeue"], "false", item.name);
    assert.equal(res.outputs["should-disable"], "false", item.name);
    assert.equal(res.outputs["auto-merge-status"], "already-queued", item.name);
    assert.match(res.summaryMarkdown, /^### auto-merge - PASS$/mu, item.name);
  }

  const dequeueCases: readonly {
    readonly name: string;
    readonly payload: Record<string, unknown>;
  }[] = [
    {
      name: "active hold label on current head SHA",
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: makeQueuedPr({
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "do-not-merge" }],
          },
        }),
      },
    },
    {
      name: "failed required check on current head SHA",
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: makeQueuedPr({
          checks: [{ name: "CI Status", state: "FAILURE" }],
        }),
      },
    },
  ];

  for (const item of dequeueCases) {
    const res = await executeCommandAsync({
      command: "evaluate-auto-merge",
      workspaceDir: process.cwd(),
      payload: item.payload,
    });
    assert.equal(res.outputs["should-dequeue"], "true", item.name);
    assert.equal(res.outputs["auto-merge-status"], "dequeue", item.name);
  }
});
