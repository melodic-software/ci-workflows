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
