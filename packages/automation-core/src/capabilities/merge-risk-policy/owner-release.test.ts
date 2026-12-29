import assert from "node:assert/strict";
import test from "node:test";

import {
  formatOwnerReleaseReceiptComment,
  parseOwnerReleaseCommand,
  verifyOwnerReleaseReceipt,
} from "./index.ts";
import { HEAD_SHA, OLD_SHA } from "./merge-risk-policy.fixture.ts";

test("verifyOwnerReleaseReceipt enforces SHA binding, owner identity, and hold timestamp", () => {
  const marker = formatOwnerReleaseReceiptComment(HEAD_SHA);
  assert.equal(parseOwnerReleaseCommand(marker)?.shaToken, HEAD_SHA);
  assert.equal(parseOwnerReleaseCommand("/release-hold a1b2c3d")?.shaToken, "a1b2c3d");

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

  const commandRelease = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(commandRelease.valid, true);
  assert.equal(commandRelease.source, "owner-release-command");
  assert.equal(commandRelease.matchedSha, HEAD_SHA);

  const shortPrefixRejectedByDefault = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA.slice(0, 8)}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(shortPrefixRejectedByDefault.valid, false);

  const missingHoldTimestampRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(missingHoldTimestampRejected.valid, false);

  assert.equal(parseOwnerReleaseCommand(`log output\n${marker}`), null);
  assert.equal(parseOwnerReleaseCommand("```\n/release-hold a1b2c3d\n```"), null);

  const appCommentRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
        performedViaGithubApp: true,
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(appCommentRejected.valid, false);

  const editedCommentRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:35:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(editedCommentRejected.valid, false);

  const missingUpdatedAtRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(missingUpdatedAtRejected.valid, false);

  const staleShaRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    holdCreatedAt: "2026-12-25T18:00:00Z",
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${OLD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(staleShaRejected.valid, false);

  const untrustedActorRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    holdCreatedAt: "2026-12-25T18:00:00Z",
    comments: [
      {
        authorLogin: "outsider",
        body: formatOwnerReleaseReceiptComment(HEAD_SHA),
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(untrustedActorRejected.valid, false);

  const preHoldRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: formatOwnerReleaseReceiptComment(HEAD_SHA),
        createdAt: "2026-12-25T17:00:00Z",
        updatedAt: "2026-12-25T17:00:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(preHoldRejected.valid, false);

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

  const malformedHoldTimestamp = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: formatOwnerReleaseReceiptComment(HEAD_SHA),
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "not-a-valid-date",
  });
  assert.equal(malformedHoldTimestamp.valid, false);
});

test("the release command counts on the first line, with an explanation only below it", () => {
  const command = `/release-hold ${HEAD_SHA}`;
  const accepted = [
    command,
    `${command}\n\nAll checks passed.`,
    `${command} \r\nAll checks passed.`,
    `\r\n  \n${command}`,
  ];
  for (const body of accepted) {
    assert.equal(parseOwnerReleaseCommand(body)?.shaToken, HEAD_SHA, body);
  }
  const refused = [
    `Do not post this:\n${command}`,
    `> ${command}`,
    `${command} is wrong`,
    `    ${command}`,
    `\n    ${command}\n\nThis is how a release looks.`,
  ];
  for (const body of refused) {
    assert.equal(parseOwnerReleaseCommand(body), null, body);
  }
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
  ]) {
    assert.equal(refused.valid, false);
  }
});
