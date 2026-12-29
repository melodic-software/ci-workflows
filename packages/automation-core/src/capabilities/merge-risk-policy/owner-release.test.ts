import assert from "node:assert/strict";
import test from "node:test";

import { verifyOwnerReleaseReceipt } from "./index.ts";
import { HEAD_SHA, OLD_SHA } from "./merge-risk-policy.fixture.ts";

test("only the latest decisive review of the owner releases the commit", () => {
  const approvedReview = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    reviews: [
      {
        authorId: 101,
        authorLogin: "owner",
        state: "APPROVED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(approvedReview.valid, true);
  assert.equal(approvedReview.source, "owner-review-approval");

  const supersededChangesRequested = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    reviews: [
      {
        authorId: 101,
        authorLogin: "owner",
        state: "APPROVED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:10:00Z",
      },
      {
        authorId: 101,
        authorLogin: "owner",
        state: "CHANGES_REQUESTED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:20:00Z",
      },
    ],
  });
  assert.equal(supersededChangesRequested.valid, false);

  const supersededDismissed = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    reviews: [
      {
        authorId: 101,
        authorLogin: "owner",
        state: "APPROVED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:10:00Z",
      },
      {
        authorId: 101,
        authorLogin: "owner",
        state: "DISMISSED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:20:00Z",
      },
    ],
  });
  assert.equal(supersededDismissed.valid, false);
});

test("removing needs-human releases only the held commit, by the owner, after the hold", () => {
  const removal = {
    heldSha: HEAD_SHA,
    authorId: 101,
    authorLogin: "owner",
    removedAt: "2026-12-25T18:30:00Z",
  };
  const release = (more: object, input: object = {}) =>
    verifyOwnerReleaseReceipt({
      expectedHeadSha: HEAD_SHA,
      trustedOwnerIds: [101],
      holdCreatedAt: "2026-12-25T18:00:00Z",
      labelRemoval: { ...removal, ...more },
      ...input,
    });
  assert.equal(release({}).source, "owner-label-removal");
  assert.equal(release({}).matchedSha, HEAD_SHA);
  for (const refused of [
    release({ heldSha: OLD_SHA }),
    release({ authorId: 202, authorLogin: "other" }),
    release({ performedViaGithubApp: true }),
    release({ removedAt: "2026-12-25T17:00:00Z" }),
    release({ removedAt: undefined }),
    release({}, { holdCreatedAt: undefined }),
    release({}, { holdCreatedAt: "not-a-valid-date" }),
    release({}, { trustedOwnerIds: [] }),
  ]) {
    assert.equal(refused.valid, false);
  }
});
