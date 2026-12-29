import type { OwnerReleaseVerificationInput } from "#automation-core";

import { asRecord } from "./auto-merge-snapshot.ts";

function readLabelRemoval(raw: unknown): OwnerReleaseVerificationInput["labelRemoval"] {
  const removal = asRecord(raw);
  return typeof removal?.heldSha === "string"
    ? (removal as unknown as OwnerReleaseVerificationInput["labelRemoval"])
    : undefined;
}

export function buildOwnerReleaseInput(
  rawOwnerRelease: Record<string, unknown>,
  headSha: string,
  trustedOwnerIds: readonly number[],
): OwnerReleaseVerificationInput {
  return {
    expectedHeadSha: headSha,
    reviews: Array.isArray(rawOwnerRelease.reviews) ? rawOwnerRelease.reviews : [],
    trustedOwnerIds,
    labelRemoval: readLabelRemoval(rawOwnerRelease.labelRemoval),
    ...(typeof rawOwnerRelease.holdCreatedAt === "string"
      ? { holdCreatedAt: rawOwnerRelease.holdCreatedAt }
      : {}),
  };
}
