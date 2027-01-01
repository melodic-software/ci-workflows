import { isActionRequiredComment } from "#automation-core/capabilities/work-triage";
import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";

const PIN_ROUTE = "/repos/{owner}/{repo}/issues/comments/{comment_id}/pin";

const PINNED_COMMENT_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { pinnedIssueComment { issueComment { fullDatabaseId body author { __typename login } } } } } }";

export function readRequestId(pinnedIssueComment) {
  const comment = pinnedIssueComment?.issueComment;
  return comment && isTrustedAutomationBotComment(comment) && isActionRequiredComment(comment.body)
    ? Number(comment.fullDatabaseId)
    : undefined;
}

export async function findRequest({ github, context, issueNumber }) {
  const { repository } = await github.graphql(PINNED_COMMENT_QUERY, {
    ...context.repo,
    number: issueNumber,
  });
  return readRequestId(repository.issue.pinnedIssueComment);
}

async function setPinned({ github, context }, method, commentId) {
  await github.request(`${method} ${PIN_ROUTE}`, { ...context.repo, comment_id: commentId });
}

export async function pinRequest(options, body) {
  const { github, context, issueNumber } = options;
  const openId = await findRequest(options);
  if (openId) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: openId, body });
    return;
  }
  const { data: comment } = await github.rest.issues.createComment({
    ...context.repo,
    issue_number: issueNumber,
    body,
  });
  try {
    await setPinned(options, "PUT", comment.id);
  } catch (error) {
    await github.rest.issues.deleteComment({ ...context.repo, comment_id: comment.id });
    throw error;
  }
}

export async function unpinRequest(options) {
  const openId = await findRequest(options);
  if (openId) await setPinned(options, "DELETE", openId);
}
