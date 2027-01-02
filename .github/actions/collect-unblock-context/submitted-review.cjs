"use strict";

function readSubmittedReview({ reviewId, reviews, threads }) {
  if (!reviewId) return {};
  const review = reviews.find(({ id }) => String(id) === reviewId);
  if (!review) throw new Error(`Review ${reviewId} is not on this pull request.`);
  const opened = threads.flatMap(({ id, isResolved, path, line, comments }) => {
    const [first] = comments.nodes;
    return !isResolved && first?.pullRequestReview?.fullDatabaseId === reviewId
      ? [{ id, path, line: line ?? undefined, body: first.body }]
      : [];
  });
  return { submittedReview: { id: reviewId, body: review.body ?? "", threads: opened } };
}

module.exports = { readSubmittedReview };
