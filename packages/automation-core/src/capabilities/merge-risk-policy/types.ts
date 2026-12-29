export type { OwnerReleaseVerification } from "#shared/kernel/index.ts";

export interface ChangedPath {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
  readonly status?: string | null | undefined;
}

export interface OwnerReleaseReviewInput {
  readonly authorLogin?: string | undefined;
  readonly authorId?: number | undefined;
  readonly state: string;
  readonly commitId?: string | undefined;
  readonly submittedAt?: string | undefined;
}

/** The removal of the `needs-human` label that a review of `heldSha` had added. */
export interface OwnerLabelRemovalInput {
  readonly authorLogin?: string | undefined;
  readonly authorId?: number | undefined;
  readonly heldSha: string;
  readonly removedAt?: string | undefined;
  readonly performedViaGithubApp?: boolean | undefined;
}

export interface OwnerReleaseVerificationInput {
  readonly expectedHeadSha: string;
  readonly reviews?: readonly OwnerReleaseReviewInput[] | undefined;
  readonly labelRemoval?: OwnerLabelRemovalInput | undefined;
  readonly trustedOwnerIds?: readonly number[] | undefined;
  readonly trustedOwnerLogins?: readonly string[] | undefined;
  readonly holdCreatedAt?: string | undefined;
}
