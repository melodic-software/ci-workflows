import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AUTO_MERGE_QUERY,
  buildEnableAutoMergeMutation,
  ENABLE_AUTO_MERGE_MUTATION,
  evaluateAutoMergeEligibility,
  MERGE_HOLD_LABELS,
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
  assert.equal(normalizeAutoMergePrNode(null), null);
});
