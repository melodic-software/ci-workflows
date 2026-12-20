import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateReviewTrigger,
  validateDispatchedPullRequest,
} from "./resolve.mjs";

const REPO = "melodic-software/claude-code-plugins";
const REPO_ID = "1277265216";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function openPr(overrides = {}) {
  return {
    number: 42,
    state: "open",
    draft: false,
    labels: [],
    head: {
      sha: SHA_A,
      repo: { full_name: REPO, id: Number(REPO_ID) },
    },
    ...overrides,
  };
}

test("workflow_dispatch always requests live PR check even when inputHeadSha is valid", () => {
  const res = evaluateReviewTrigger({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    repository: REPO,
    repositoryId: REPO_ID,
    verifyProceed: "true",
    inputPrNumber: "42",
    inputHeadSha: SHA_A,
  });
  assert.equal(res.proceed, true);
  assert.equal(res.needsPullRequestCheck, true);
  assert.equal(res.headSha, SHA_A);
});

test("workflow_dispatch refuses malformed non-empty inputHeadSha", () => {
  const res = evaluateReviewTrigger({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    repository: REPO,
    repositoryId: REPO_ID,
    verifyProceed: "true",
    inputPrNumber: "42",
    inputHeadSha: "not-a-sha",
  });
  assert.equal(res.proceed, false);
  assert.equal(res.reason, "invalid-head-sha");
});

test("validateDispatchedPullRequest accepts an open, non-draft, unheld, same-repo PR at matching head", () => {
  const res = validateDispatchedPullRequest(openPr(), {
    repository: REPO,
    repositoryId: REPO_ID,
    prNumber: "42",
    inputHeadSha: SHA_A,
  });
  assert.deepEqual(res, {
    proceed: true,
    reason: "dispatch",
    prNumber: "42",
    headSha: SHA_A,
  });
});

test("validateDispatchedPullRequest resolves head SHA when inputHeadSha is omitted", () => {
  const res = validateDispatchedPullRequest(openPr(), {
    repository: REPO,
    repositoryId: REPO_ID,
    prNumber: "42",
    inputHeadSha: "",
  });
  assert.equal(res.proceed, true);
  assert.equal(res.headSha, SHA_A);
});

test("validateDispatchedPullRequest rejects closed, draft, held, cross-repo, and stale-SHA PRs", () => {
  assert.equal(
    validateDispatchedPullRequest(openPr({ state: "closed" }), {
      repository: REPO,
      repositoryId: REPO_ID,
      prNumber: "42",
      inputHeadSha: SHA_A,
    }).reason,
    "pull-request-not-open",
  );
  assert.equal(
    validateDispatchedPullRequest(openPr({ draft: true }), {
      repository: REPO,
      repositoryId: REPO_ID,
      prNumber: "42",
      inputHeadSha: SHA_A,
    }).reason,
    "draft-pr",
  );
  assert.equal(
    validateDispatchedPullRequest(
      openPr({ labels: [{ name: "Do-Not-Merge" }] }),
      {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      },
    ).reason,
    "hold-label-present",
  );
  assert.equal(
    validateDispatchedPullRequest(
      openPr({
        head: { sha: SHA_A, repo: { full_name: "fork/repo", id: 999 } },
      }),
      {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      },
    ).reason,
    "cross-repository-pr",
  );
  assert.equal(
    validateDispatchedPullRequest(
      openPr({
        head: { sha: SHA_B, repo: { full_name: REPO, id: Number(REPO_ID) } },
      }),
      {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      },
    ).reason,
    "head-sha-mismatch",
  );
});

test("evaluateReviewTrigger skips melodic-standards-sync[bot] on chore/standards-sync only", () => {
  const skipped = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: {
      action: "synchronize",
      sender: { login: "melodic-standards-sync[bot]" },
      pull_request: openPr({
        user: { login: "melodic-standards-sync[bot]" },
        head: {
          sha: SHA_A,
          ref: "chore/standards-sync",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    },
  });
  assert.equal(skipped.proceed, false);
  assert.equal(skipped.reason, "standards-sync-bot-pr");

  const wrongBranch = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: {
      action: "synchronize",
      sender: { login: "melodic-standards-sync[bot]" },
      pull_request: openPr({
        user: { login: "melodic-standards-sync[bot]" },
        head: {
          sha: SHA_A,
          ref: "feat/other",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    },
  });
  assert.equal(wrongBranch.proceed, true);

  const humanSender = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: {
      action: "synchronize",
      sender: { login: "kyle-sexton" },
      pull_request: openPr({
        user: { login: "melodic-standards-sync[bot]" },
        head: {
          sha: SHA_A,
          ref: "chore/standards-sync",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    },
  });
  assert.equal(humanSender.proceed, true);
});
