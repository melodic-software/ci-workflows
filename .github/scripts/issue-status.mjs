export const TODO_STATUS = "Todo";
export const BACKLOG_STATUS = "Backlog";
const IN_PROGRESS_STATUS = "In progress";

const API_VERSION = "2026-03-10";
const ISSUE_ROUTE = "/repos/{owner}/{repo}/issues/{issue_number}";

// Why: an open status reopens a closed issue, so the state is read immediately before the write.
async function setOpenIssueStatus({ github, context, core, issueNumber, onlyFrom }, status) {
  const request = {
    ...context.repo,
    issue_number: issueNumber,
    headers: { "X-GitHub-Api-Version": API_VERSION },
  };
  const warn = (reason) =>
    core?.warning?.(`Could not set the status ${status} on issue #${issueNumber}: ${reason}`);
  try {
    const { data: issue } = await github.request(`GET ${ISSUE_ROUTE}`, request);
    if (issue.state === "closed") return "closed";
    if (onlyFrom && (issue.status?.name ?? issue.status) !== onlyFrom) return "kept";
    // Why: the status goes alone: if GitHub cannot save it, it drops the other changes too.
    const { data } = await github.request(`PATCH ${ISSUE_ROUTE}`, {
      ...request,
      status,
    });
    if ((data?.status?.name ?? data?.status) === status) return "set";
    warn("GitHub answered without it.");
  } catch (error) {
    warn(error?.message || error);
  }
  return "unset";
}

export const setTodoStatus = (options) => setOpenIssueStatus(options, TODO_STATUS);

export const setInProgressStatus = (options) => setOpenIssueStatus(options, IN_PROGRESS_STATUS);
