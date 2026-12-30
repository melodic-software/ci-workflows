import { parseClosesIssue } from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";
const NO_SUCH_ISSUE_STATUSES = new Set([404, 410]);
const REMEDY = "Fix: enter the number of an existing issue, or leave closes_issue empty.";

export async function resolveClosesIssue({
  apiUrl,
  token,
  repository,
  closesIssue,
  fetchImpl = fetch,
}) {
  const { issueNumber } = parseClosesIssue(closesIssue);
  if (issueNumber === undefined) return "";
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${repository}/issues/${issueNumber}`;
  const noUsableAnswer = (cause) => {
    throw new Error(
      `closes_issue names #${issueNumber}, but GitHub gave no usable answer about it. Fix: start the run again.`,
      { cause },
    );
  };
  const response = await fetchImpl(url, {
    headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
    redirect: "manual",
  }).catch(noUsableAnswer);
  if (response.status === 301) {
    throw new Error(
      `closes_issue names #${issueNumber}, whose address in ${repository} is redirected: either the repository has a new name or the issue was moved. Fix: check the present name of the repository and enter the number of an issue in it, or leave closes_issue empty.`,
    );
  }
  if (NO_SUCH_ISSUE_STATUSES.has(response.status)) {
    throw new Error(
      `closes_issue names #${issueNumber}, which does not exist in ${repository}. ${REMEDY}`,
    );
  }
  const issue = await response.json().catch(noUsableAnswer);
  if (!response.ok) {
    throw new Error(
      `Failed to read issue #${issueNumber} from closes_issue (HTTP ${response.status})`,
    );
  }
  if (issue.pull_request) {
    throw new Error(`closes_issue names #${issueNumber}, which is a pull request. ${REMEDY}`);
  }
  if (issue.state === "closed") {
    throw new Error(
      `closes_issue names #${issueNumber}, which is closed already. Fix: reopen it, enter the number of an open issue, or leave closes_issue empty.`,
    );
  }
  return String(issueNumber);
}
