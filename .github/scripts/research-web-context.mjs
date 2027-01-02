import {
  isTrustedAuthor,
  isUntrustedFeedbackBody,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";

export function selectTrustedContext({ issue, comments, corePkg, trustedList }) {
  const isFromTrustedAuthor = (item) =>
    isTrustedAuthor(
      item.author ?? item.user,
      item.authorAssociation ?? item.author_association,
      trustedList,
    );
  const allowed = !isUntrustedFeedbackBody(issue.body) && isFromTrustedAuthor(issue);
  if (!allowed) return { allowed, comments: [] };
  return {
    allowed,
    comments: selectReporterContextComments(comments, issue.user, corePkg, trustedList).filter(
      isFromTrustedAuthor,
    ),
  };
}
