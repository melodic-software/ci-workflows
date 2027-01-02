import type { MaintainerOrder, SubmittedReview } from "#automation-core";

export function readMaintainerOrder(
  payload: Readonly<Record<string, unknown>>,
): MaintainerOrder | undefined {
  const { submittedReview, rejectionComment, rejectedRunId } = payload;
  if (submittedReview !== undefined) {
    return { mode: "resolve-review", review: submittedReview as SubmittedReview };
  }
  return typeof rejectionComment === "string"
    ? { mode: "resolve-rejection", rejectedRunId: String(rejectedRunId), comment: rejectionComment }
    : undefined;
}
