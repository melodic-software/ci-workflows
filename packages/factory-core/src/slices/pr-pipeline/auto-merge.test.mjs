import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AUTO_MERGE_QUERY,
  buildDequeuePullRequestMutation,
  buildDisableAutoMergeMutation,
  buildEnableAutoMergeMutation,
  buildEnqueuePullRequestMutation,
  buildMergePullRequestMutation,
  DEQUEUE_PULL_REQUEST_MUTATION,
  DISABLE_AUTO_MERGE_MUTATION,
  ENABLE_AUTO_MERGE_MUTATION,
  ENQUEUE_PULL_REQUEST_MUTATION,
  evaluateAutoMergeEligibility,
  MERGE_HOLD_LABELS,
  MERGE_PULL_REQUEST_MUTATION,
  normalizeAutoMergePrNode,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** @param {Record<string, any>} [overrides] */
function makeGraphQlPullRequest(overrides = {}) {
  return {
    id: "PR_kwDOA12345",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    headRefOid: SHA_A,
    headRepository: { nameWithOwner: "example-org/sample-repo" },
    baseRepository: { nameWithOwner: "example-org/sample-repo" },
    autoMergeRequest: null,
    labels: {
      pageInfo: { hasNextPage: false },
      nodes: [{ name: "agent-ready" }],
    },
    reviewThreads: {
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      nodes: [{ isResolved: true }],
    },
    ...overrides,
  };
}

test("evaluateAutoMergeEligibility returns eligible with SHA-bound SQUASH mutation when all gates pass", () => {
  const result = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest(),
  });

  assert.equal(result.status, "eligible");
  assert.equal(result.shouldEnable, true);
  assert.equal(result.shouldDisable, false);
  assert.equal(result.shouldEnqueue, false);
  assert.equal(result.shouldMerge, false);
  assert.deepEqual(result.blockingReasons, []);
  assert.deepEqual(result.matchedHoldLabels, []);
  assert.equal(result.unresolvedThreadCount, 0);
  assert.ok(result.mutation !== null);
  assert.equal(result.mutation.query, ENABLE_AUTO_MERGE_MUTATION);
  assert.match(result.mutation.query, /enablePullRequestAutoMerge/u);
  assert.match(result.mutation.query, /mergeMethod:\s*SQUASH/u);
  assert.match(result.mutation.query, /expectedHeadOid:\s*\$expectedHeadOid/u);
  assert.deepEqual(result.mutation.variables, {
    pullRequestId: "PR_kwDOA12345",
    expectedHeadOid: SHA_A,
  });
  assert.match(AUTO_MERGE_QUERY, /reviewThreads\(first:\s*100\)/u);
});

test("evaluateAutoMergeEligibility is idempotent when autoMergeRequest is already armed", () => {
  const result = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
    }),
  });

  assert.equal(result.status, "already-armed");
  assert.equal(result.shouldEnable, false);
  assert.equal(result.shouldDisable, false);
  assert.equal(result.mutation, null);
  assert.match(result.reason, /already enabled/u);
});

test("evaluateAutoMergeEligibility blocks when stage disabled, verdict not pass, verifyHold true, draft, closed, or stale head", () => {
  const cases = [
    {
      name: "stage disabled",
      input: {
        mergeEnabled: false,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest(),
      },
      pattern: /stages\.merge\.enabled is false/u,
    },
    {
      name: "hold outcome",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "hold",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest(),
      },
      pattern: /pipeline-outcome is 'hold'/u,
    },
    {
      name: "fail outcome",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "fail",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest(),
      },
      pattern: /pipeline-outcome is 'fail'/u,
    },
    {
      name: "verifyHold true",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: true,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest(),
      },
      pattern: /verify-hold is true/u,
    },
    {
      name: "draft PR",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest({ isDraft: true }),
      },
      pattern: /draft/u,
    },
    {
      name: "closed PR",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest({ state: "MERGED" }),
      },
      pattern: /state is 'MERGED'/u,
    },
    {
      name: "stale head SHA",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: makeGraphQlPullRequest({ headRefOid: SHA_B }),
      },
      pattern: /headRefOid .* does not match/u,
    },
    {
      name: "missing PR node",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: null,
      },
      pattern: /metadata is unavailable/u,
    },
  ];

  for (const tc of cases) {
    const res = evaluateAutoMergeEligibility(tc.input);
    assert.equal(res.status, "skipped", tc.name);
    assert.equal(res.shouldEnable, false, tc.name);
    assert.equal(res.mutation, null, tc.name);
    assert.match(res.reason, tc.pattern, tc.name);
  }
});

test("evaluateAutoMergeEligibility blocks forks via isCrossRepository, repo mismatch, or deleted head repo", () => {
  for (const pullRequest of [
    makeGraphQlPullRequest({ isCrossRepository: true }),
    makeGraphQlPullRequest({
      headRepository: { nameWithOwner: "fork-user/sample-repo" },
    }),
    makeGraphQlPullRequest({ headRepository: null }),
  ]) {
    const res = evaluateAutoMergeEligibility({
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest,
    });
    assert.equal(res.status, "skipped");
    assert.equal(res.shouldEnable, false);
    assert.match(res.reason, /fork/u);
  }
});

test("evaluateAutoMergeEligibility blocks all merge-hold labels case-insensitively", () => {
  assert.deepEqual(MERGE_HOLD_LABELS, [
    "needs-human",
    "needs-owner-decision",
    "security: outside-actor",
    "do-not-merge",
    "wip",
  ]);

  for (const label of [...MERGE_HOLD_LABELS, "WIP", "Needs-Human"]) {
    const res = evaluateAutoMergeEligibility({
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest: makeGraphQlPullRequest({
        labels: {
          pageInfo: { hasNextPage: false },
          nodes: [{ name: label }],
        },
      }),
    });
    assert.equal(res.status, "skipped", label);
    assert.equal(res.shouldEnable, false, label);
    assert.deepEqual(res.matchedHoldLabels, [label]);
    assert.match(res.reason, /merge-hold label/u);
  }
});

test("evaluateAutoMergeEligibility blocks unresolved review threads and fails closed on truncated GraphQL connections", () => {
  const unresolved = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      reviewThreads: {
        totalCount: 3,
        pageInfo: { hasNextPage: false },
        nodes: [
          { isResolved: true },
          { isResolved: false },
          { isResolved: false },
        ],
      },
    }),
  });
  assert.equal(unresolved.status, "skipped");
  assert.equal(unresolved.unresolvedThreadCount, 2);
  assert.match(unresolved.reason, /2 unresolved review thread/u);

  const truncatedThreads = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      reviewThreads: {
        totalCount: 101,
        pageInfo: { hasNextPage: true },
        nodes: [{ isResolved: true }],
      },
    }),
  });
  assert.equal(truncatedThreads.status, "skipped");
  assert.match(truncatedThreads.reason, /reviewThreads list was truncated/u);

  const truncatedLabels = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      labels: {
        pageInfo: { hasNextPage: true },
        nodes: [],
      },
    }),
  });
  assert.equal(truncatedLabels.status, "skipped");
  assert.match(truncatedLabels.reason, /labels list was truncated/u);
});

test("buildEnableAutoMergeMutation and normalizeAutoMergePrNode fail closed on invalid inputs", () => {
  assert.throws(
    () =>
      buildEnableAutoMergeMutation({
        pullRequestId: "",
        expectedHeadOid: SHA_A,
      }),
    /pullRequestId/u,
  );
  assert.throws(
    () =>
      buildEnableAutoMergeMutation({
        pullRequestId: "PR_1",
        expectedHeadOid: "not-a-sha",
      }),
    /40-hex/u,
  );
  assert.throws(
    () => buildDisableAutoMergeMutation({ pullRequestId: "" }),
    /pullRequestId/u,
  );
  assert.equal(normalizeAutoMergePrNode(null), null);
});

test("evaluateAutoMergeEligibility returns disarm with disablePullRequestAutoMerge mutation when already armed and any gate fails", () => {
  const armedPr = (overrides = {}) =>
    makeGraphQlPullRequest({
      autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
      ...overrides,
    });

  const cases = [
    {
      name: "hold outcome",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "hold",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr(),
      },
      pattern: /pipeline-outcome is 'hold'/u,
    },
    {
      name: "escalate outcome",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "escalate",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr(),
      },
      pattern: /pipeline-outcome is 'escalate'/u,
    },
    {
      name: "fail outcome",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "fail",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr(),
      },
      pattern: /pipeline-outcome is 'fail'/u,
    },
    {
      name: "verifyHold true",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: true,
        headSha: SHA_A,
        pullRequest: armedPr(),
      },
      pattern: /verify-hold is true/u,
    },
    {
      name: "hold label",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr({
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "do-not-merge" }],
          },
        }),
      },
      pattern: /merge-hold label/u,
    },
    {
      name: "unresolved review thread",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr({
          reviewThreads: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [{ isResolved: false }],
          },
        }),
      },
      pattern: /1 unresolved review thread/u,
    },
    {
      name: "draft PR",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr({ isDraft: true }),
      },
      pattern: /draft/u,
    },
    {
      name: "fork PR",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr({ isCrossRepository: true }),
      },
      pattern: /fork/u,
    },
    {
      name: "stale head SHA",
      input: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pullRequest: armedPr({ headRefOid: SHA_B }),
      },
      pattern: /headRefOid .* does not match/u,
    },
  ];

  for (const tc of cases) {
    const res = evaluateAutoMergeEligibility(tc.input);
    assert.equal(res.status, "disarm", tc.name);
    assert.equal(res.shouldEnable, false, tc.name);
    assert.equal(res.shouldDisable, true, tc.name);
    assert.equal(res.shouldEnqueue, false, tc.name);
    assert.equal(res.shouldMerge, false, tc.name);
    assert.match(res.reason, tc.pattern, tc.name);
    assert.ok(res.mutation !== null, tc.name);
    assert.equal(res.mutation.query, DISABLE_AUTO_MERGE_MUTATION, tc.name);
    assert.match(res.mutation.query, /disablePullRequestAutoMerge/u, tc.name);
    assert.deepEqual(
      res.mutation.variables,
      { pullRequestId: "PR_kwDOA12345" },
      tc.name,
    );
  }
});

test("evaluateAutoMergeEligibility skips disarm when stage disabled, PR not OPEN, or node id missing", () => {
  for (const input of [
    {
      mergeEnabled: false,
      pipelineOutcome: "hold",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest: makeGraphQlPullRequest({
        autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
      }),
    },
    {
      mergeEnabled: true,
      pipelineOutcome: "hold",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest: makeGraphQlPullRequest({
        state: "MERGED",
        autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
      }),
    },
    {
      mergeEnabled: true,
      pipelineOutcome: "hold",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest: makeGraphQlPullRequest({
        id: "",
        autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
      }),
    },
  ]) {
    const res = evaluateAutoMergeEligibility(input);
    assert.equal(res.status, "skipped");
    assert.equal(res.shouldEnable, false);
    assert.equal(res.shouldDisable, false);
    assert.equal(res.mutation, null);
  }
});

test("evaluateAutoMergeEligibility handles already-queued and CLEAN PRs for merge-queue and non-merge-queue repos", () => {
  const queued = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      isInMergeQueue: true,
      mergeStateStatus: "CLEAN",
      mergeQueue: { id: "MQ_1" },
    }),
  });
  assert.equal(queued.status, "already-queued");
  assert.equal(queued.shouldEnable, false);
  assert.equal(queued.shouldDisable, false);
  assert.equal(queued.shouldEnqueue, false);
  assert.equal(queued.shouldMerge, false);
  assert.equal(queued.mutation, null);

  const enqueue = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      isInMergeQueue: false,
      mergeStateStatus: "CLEAN",
      mergeQueue: { id: "MQ_1" },
    }),
  });
  assert.equal(enqueue.status, "enqueue");
  assert.equal(enqueue.shouldEnqueue, true);
  assert.equal(enqueue.shouldEnable, false);
  assert.equal(enqueue.shouldMerge, false);
  assert.equal(enqueue.mutation?.query, ENQUEUE_PULL_REQUEST_MUTATION);
  assert.deepEqual(enqueue.mutation?.variables, {
    pullRequestId: "PR_kwDOA12345",
    expectedHeadOid: SHA_A,
  });

  const directMerge = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      isInMergeQueue: false,
      mergeStateStatus: "CLEAN",
      mergeQueue: null,
    }),
  });
  assert.equal(directMerge.status, "merge");
  assert.equal(directMerge.shouldMerge, true);
  assert.equal(directMerge.shouldEnable, false);
  assert.equal(directMerge.shouldEnqueue, false);
  assert.equal(directMerge.mutation?.query, MERGE_PULL_REQUEST_MUTATION);
  assert.deepEqual(directMerge.mutation?.variables, {
    pullRequestId: "PR_kwDOA12345",
    expectedHeadOid: SHA_A,
  });

  assert.throws(
    () =>
      buildEnqueuePullRequestMutation({
        pullRequestId: "",
        expectedHeadOid: SHA_A,
      }),
    /pullRequestId/u,
  );
  assert.throws(
    () =>
      buildMergePullRequestMutation({
        pullRequestId: "PR_1",
        expectedHeadOid: "bad",
      }),
    /40-hex/u,
  );
  assert.throws(
    () => buildDequeuePullRequestMutation({ pullRequestId: "" }),
    /pullRequestId/u,
  );
});

test("evaluateAutoMergeEligibility treats UNSTABLE and HAS_HOOKS like CLEAN for enqueue and direct merge", () => {
  for (const mergeStateStatus of ["UNSTABLE", "HAS_HOOKS"]) {
    const enq = evaluateAutoMergeEligibility({
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest: makeGraphQlPullRequest({
        isInMergeQueue: false,
        mergeStateStatus,
        mergeQueue: { id: "MQ_1" },
      }),
    });
    assert.equal(enq.status, "enqueue", `${mergeStateStatus} enqueue`);
    assert.equal(enq.shouldEnqueue, true);
    assert.equal(enq.mutation?.query, ENQUEUE_PULL_REQUEST_MUTATION);

    const direct = evaluateAutoMergeEligibility({
      mergeEnabled: true,
      pipelineOutcome: "pass",
      verifyHold: false,
      headSha: SHA_A,
      pullRequest: makeGraphQlPullRequest({
        isInMergeQueue: false,
        mergeStateStatus,
        mergeQueue: null,
      }),
    });
    assert.equal(direct.status, "merge", `${mergeStateStatus} merge`);
    assert.equal(direct.shouldMerge, true);
    assert.equal(direct.mutation?.query, MERGE_PULL_REQUEST_MUTATION);
  }
});

test("evaluateAutoMergeEligibility returns dequeue when blocked and in merge queue (with optional disarm)", () => {
  const queuedOnly = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "hold",
    verifyHold: false,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      isInMergeQueue: true,
      autoMergeRequest: null,
      mergeQueue: { id: "MQ_1" },
    }),
  });
  assert.equal(queuedOnly.status, "dequeue");
  assert.equal(queuedOnly.shouldDequeue, true);
  assert.equal(queuedOnly.shouldDisable, false);
  assert.equal(queuedOnly.shouldEnable, false);
  assert.equal(queuedOnly.mutation?.query, DEQUEUE_PULL_REQUEST_MUTATION);
  assert.deepEqual(queuedOnly.mutation?.variables, {
    pullRequestId: "PR_kwDOA12345",
  });

  const queuedAndArmed = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: true,
    headSha: SHA_A,
    pullRequest: makeGraphQlPullRequest({
      isInMergeQueue: true,
      autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
      mergeQueue: { id: "MQ_1" },
    }),
  });
  assert.equal(queuedAndArmed.status, "dequeue");
  assert.equal(queuedAndArmed.shouldDequeue, true);
  assert.equal(queuedAndArmed.shouldDisable, true);
  assert.equal(queuedAndArmed.mutation?.query, DEQUEUE_PULL_REQUEST_MUTATION);
  assert.deepEqual(queuedAndArmed.mutation?.variables, {
    pullRequestId: "PR_kwDOA12345",
  });
});
