import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

const headSha = "b".repeat(40);
const armed = { autoMergeRequest: { enabledAt: "2026-12-15T00:00:00Z" } };

function makePr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
    reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    ...overrides,
  };
}

function makeQueuedPr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return makePr({
    mergeStateStatus: "CLEAN",
    isInMergeQueue: true,
    mergeQueue: { id: "MQ_1" },
    ...armed,
    ...overrides,
  });
}

async function evaluate(
  pullRequest: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return await executeCommandAsync({
    command: "evaluate-auto-merge",
    workspaceDir: process.cwd(),
    payload: {
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha,
      pullRequest,
      ...overrides,
    },
  });
}

test("evaluate-auto-merge normalizes GraphQL pullRequest payloads for arm, enqueue, merge, and blocks", async () => {
  const armRes = await evaluate(makePr());
  assert.equal(armRes.outputs["should-enable"], "true");
  assert.equal(armRes.outputs["should-enqueue"], "false");
  assert.equal(armRes.outputs["should-merge"], "false");
  assert.deepEqual(JSON.parse(armRes.outputs["mutation-input-json"] ?? "{}"), {
    pullRequestId: "PR_gql_1",
    expectedHeadOid: headSha,
  });

  const enqueueRes = await evaluate(
    makePr({ mergeStateStatus: "CLEAN", mergeQueue: { id: "MQ_1" } }),
  );
  assert.equal(enqueueRes.outputs["should-enable"], "false");
  assert.equal(enqueueRes.outputs["should-enqueue"], "true");
  assert.equal(enqueueRes.outputs["should-merge"], "false");
  assert.deepEqual(JSON.parse(enqueueRes.outputs["mutation-input-json"] ?? "{}"), {
    pullRequestId: "PR_gql_1",
    expectedHeadOid: headSha,
  });

  const mergeRes = await evaluate(makePr({ mergeStateStatus: "CLEAN" }));
  assert.equal(mergeRes.outputs["should-enable"], "false");
  assert.equal(mergeRes.outputs["should-enqueue"], "false");
  assert.equal(mergeRes.outputs["should-merge"], "true");
  assert.deepEqual(JSON.parse(mergeRes.outputs["mutation-input-json"] ?? "{}"), {
    pullRequestId: "PR_gql_1",
    expectedHeadOid: headSha,
  });

  const dequeueRes = await evaluate(
    makePr({
      isInMergeQueue: true,
      mergeQueue: { id: "MQ_1" },
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ isResolved: false }],
      },
    }),
  );
  assert.equal(dequeueRes.outputs["should-dequeue"], "true");
  assert.equal(dequeueRes.outputs["should-enable"], "false");
  assert.deepEqual(JSON.parse(dequeueRes.outputs["mutation-input-json"] ?? "{}"), {
    pullRequestId: "PR_gql_1",
  });

  const disarmRes = await evaluate(makePr(armed), { mergeEnabled: false });
  assert.equal(disarmRes.outputs["should-disable"], "true");
  assert.deepEqual(JSON.parse(disarmRes.outputs["mutation-input-json"] ?? "{}"), {
    pullRequestId: "PR_gql_1",
  });

  const truncatedRes = await evaluate(
    makePr({
      ...armed,
      reviewThreads: {
        totalCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ isResolved: true }],
      },
    }),
  );
  assert.equal(truncatedRes.outputs["should-disable"], "true");
  assert.match(truncatedRes.outputs["auto-merge-reason"] ?? "", /truncated/u);

  const shaMismatchRes = await evaluate(makePr({ ...armed, headRefOid: "d".repeat(40) }));
  assert.equal(shaMismatchRes.outputs["should-disable"], "true");
  assert.match(shaMismatchRes.outputs["auto-merge-reason"] ?? "", /headRefOid/u);

  const forkRes = await evaluate(
    makePr({
      isCrossRepository: true,
      headRepository: { nameWithOwner: "contributor/ci-workflows" },
    }),
  );
  assert.equal(forkRes.outputs["should-enable"], "false");
  assert.match(forkRes.outputs["auto-merge-reason"] ?? "", /fork/u);
});

test("evaluate-auto-merge never dequeues or disarms queued clean PRs on transient state, disabled merge, or stale head SHA", async () => {
  const keepQueuedCases: readonly {
    readonly name: string;
    readonly pullRequest: Record<string, unknown>;
    readonly overrides?: Record<string, unknown>;
  }[] = [
    {
      name: "transient UNKNOWN mergeability while queued",
      pullRequest: makeQueuedPr({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }),
    },
    {
      name: "pending check while queued",
      pullRequest: makeQueuedPr({ checks: [{ name: "CI Status", state: "PENDING" }] }),
    },
    {
      name: "mergeEnabled false on clean queued PR without hold or failing check",
      pullRequest: makeQueuedPr(),
      overrides: { mergeEnabled: false },
    },
    {
      name: "pipelineOutcome fail without hold label, verifyHold, conflict, or failing check",
      pullRequest: makeQueuedPr(),
      overrides: { pipelineOutcome: "fail" },
    },
    {
      name: "stale workflow run on superseded head SHA even with hold label or failed check",
      pullRequest: makeQueuedPr({
        headRefOid: "f".repeat(40),
        labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "needs-human" }] },
        checks: [{ name: "CI Status", state: "FAILURE" }],
      }),
      overrides: { pipelineOutcome: "fail", verifyHold: true },
    },
  ];

  for (const item of keepQueuedCases) {
    const res = await evaluate(item.pullRequest, item.overrides);
    assert.equal(res.outputs["should-dequeue"], "false", item.name);
    assert.equal(res.outputs["should-disable"], "false", item.name);
    assert.equal(res.outputs["auto-merge-status"], "already-queued", item.name);
    assert.match(res.summaryMarkdown, /^### auto-merge - PASS$/mu, item.name);
  }

  const dequeueCases: readonly {
    readonly name: string;
    readonly pullRequest: Record<string, unknown>;
  }[] = [
    {
      name: "active hold label on current head SHA",
      pullRequest: makeQueuedPr({
        labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "do-not-merge" }] },
      }),
    },
    {
      name: "failed required check on current head SHA",
      pullRequest: makeQueuedPr({ checks: [{ name: "CI Status", state: "FAILURE" }] }),
    },
  ];

  for (const item of dequeueCases) {
    const res = await evaluate(item.pullRequest);
    assert.equal(res.outputs["should-dequeue"], "true", item.name);
    assert.equal(res.outputs["auto-merge-status"], "dequeue", item.name);
  }
});

test("evaluate-auto-merge leaves a pull request alone that is already armed, queued or held", async () => {
  const status = async (...args: Parameters<typeof evaluate>) => {
    const { outputs } = await evaluate(...args);
    return [outputs["auto-merge-status"], outputs["mutation-input-json"]];
  };
  assert.deepEqual(await status(makePr(armed)), ["already-armed", ""]);
  assert.equal((await status(makePr(armed), { mergeEnabled: false }))[0], "disarm");
  assert.equal((await status(makePr(armed), { pipelineOutcome: "hold" }))[0], "disarm");
  assert.deepEqual(await status(makeQueuedPr()), ["already-queued", ""]);
  const labels = { pageInfo: { hasNextPage: false }, nodes: [{ name: "do-not-merge" }] };
  assert.deepEqual(await status(makePr({ labels })), ["held", ""]);
});

test("evaluate-auto-merge names what is missing from the payload", async () => {
  const reason = async (...args: Parameters<typeof evaluate>) =>
    (await evaluate(...args)).outputs["auto-merge-reason"] ?? "";
  assert.match(await reason(makePr({ id: "" })), /GraphQL node id is missing/);
  assert.match(await reason(makePr({ labels: { nodes: null } })), /labels response was truncated/);
  assert.equal(
    await reason(makePr(), { pipelineOutcome: undefined, requireCleanVerdict: false }),
    "All merge gates satisfied",
  );
});
