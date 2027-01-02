const TITLE_RE = /^Submitted review ([1-9][0-9]*) of PR ([1-9][0-9]*)$/u;
const WRITE_PERMISSIONS = new Set(["admin", "write"]);

export function parseSubmittedReviewTitle(title) {
  const [, reviewId, prNumber] = TITLE_RE.exec(title) ?? [];
  return reviewId && { reviewId, prNumber: Number(prNumber) };
}

async function readUnlessMissing(request) {
  try {
    return (await request).data;
  } catch (error) {
    if (error?.status !== 404) throw error;
    return null;
  }
}

async function mayWrite({ github, owner, repo, user }) {
  const access = await readUnlessMissing(
    github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: user.login }),
  );
  return WRITE_PERMISSIONS.has(access?.permission);
}

async function hasNewComment({ github, review, ...target }) {
  if (review.state === "COMMENTED" && review.body?.trim()) return true;
  const comments = await github.paginate(github.rest.pulls.listCommentsForReview, {
    ...target,
    per_page: 100,
  });
  return comments.some(({ in_reply_to_id: repliedTo }) => !repliedTo);
}

export async function findReviewRefusal({ github, owner, repo, prNumber, reviewId, headSha }) {
  const target = { owner, repo, pull_number: prNumber, review_id: Number(reviewId) };
  const review = await readUnlessMissing(github.rest.pulls.getReview(target));
  if (!review) return "review-not-found";
  if (review.user?.type !== "User") return "review-not-by-a-person";
  if (review.commit_id !== headSha) return "review-of-another-commit";
  if (!(await mayWrite({ github, owner, repo, user: review.user }))) {
    return "reviewer-without-write-access";
  }
  const asksForWork =
    review.state === "CHANGES_REQUESTED" || (await hasNewComment({ github, review, ...target }));
  return asksForWork ? "" : "review-without-new-comment";
}
