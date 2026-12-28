export interface UnblockVerificationInput {
  readonly verificationPassed: unknown;
  readonly hasPatch: boolean;
}

export function isUnblockVerificationRejected({
  verificationPassed,
  hasPatch,
}: UnblockVerificationInput): boolean {
  if (typeof verificationPassed === "boolean") return !verificationPassed;
  return hasPatch || (verificationPassed !== undefined && verificationPassed !== null);
}
