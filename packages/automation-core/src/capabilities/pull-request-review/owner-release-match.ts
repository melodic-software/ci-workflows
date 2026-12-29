import type { OwnerReleaseVerification } from "#shared/kernel/index.ts";

const SHA40_RE = /^[0-9a-f]{40}$/u;

interface OwnerReleaseCandidate {
  readonly headSha?: string | undefined;
  readonly ownerRelease?: OwnerReleaseVerification | undefined;
}

export function isReleasedByOwner({ headSha, ownerRelease }: OwnerReleaseCandidate): boolean {
  if (!ownerRelease?.valid) return false;
  const expectedSha = (headSha ?? "").trim().toLowerCase();
  const matchedSha = (ownerRelease.matchedSha ?? "").trim().toLowerCase();
  return SHA40_RE.test(expectedSha) && matchedSha === expectedSha;
}
