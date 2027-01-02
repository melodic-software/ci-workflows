import type { SubmittedReview } from "./submitted-review.ts";

export type MaintainerOrder =
  | { readonly mode: "resolve-rejection"; readonly rejectedRunId: string; readonly comment: string }
  | { readonly mode: "resolve-review"; readonly review: SubmittedReview };

export function findOrderBlocker(
  order: MaintainerOrder,
  { orderedSha, headSha }: { readonly orderedSha: string; readonly headSha: string },
): string | undefined {
  const isRejection = order.mode === "resolve-rejection";
  if (orderedSha.toLowerCase() !== headSha.toLowerCase()) {
    return `The ${isRejection ? "merge was rejected" : "review was submitted"} for a commit that is no longer the head`;
  }
  return isRejection && order.comment.trim() === ""
    ? "The merge was rejected without a comment. Push a change, or reject with a comment to start a repair."
    : undefined;
}
