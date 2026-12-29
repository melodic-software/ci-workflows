import type { OwnerReleaseVerificationInput } from "#automation-core";

export function buildOwnerReleaseInput(
  rawOwnerRelease: Record<string, unknown>,
  headSha: string,
  trustedOwnerIds: readonly number[],
): OwnerReleaseVerificationInput {
  return {
    expectedHeadSha: headSha,
    reviews: Array.isArray(rawOwnerRelease.reviews) ? rawOwnerRelease.reviews : [],
    comments: Array.isArray(rawOwnerRelease.comments) ? rawOwnerRelease.comments : [],
    trustedOwnerIds,
    ...(typeof rawOwnerRelease.holdCreatedAt === "string"
      ? { holdCreatedAt: rawOwnerRelease.holdCreatedAt }
      : {}),
    ...(rawOwnerRelease.policy && typeof rawOwnerRelease.policy === "object"
      ? { policy: rawOwnerRelease.policy as OwnerReleaseVerificationInput["policy"] }
      : {}),
  };
}
