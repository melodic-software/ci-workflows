import { parseClosesIssue } from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";
const NO_SUCH_ISSUE_STATUSES = new Set([404, 410]);
const REMEDY = "Fix: enter the number of an existing issue, or leave closes_issue empty.";

function isNonJsonErrorPage(response) {
  const type = response.headers?.get("content-type");
  return response.status >= 400 && Boolean(type) && !type.includes("json");
}

// GitHub answers 301 both for a renamed repository, where Location keeps the
// issue number, and for a moved issue, which gets a number in its new repository.
function redirectRefusal(response, issueNumber, repository) {
  const location = response.headers?.get("location") ?? "";
  const target = /\/issues\/(\d+)$/u.exec(location)?.[1];
  const subject = `closes_issue names #${issueNumber}`;
  const otherIssue =
    "Fix: enter the number of an issue in this repository, or leave closes_issue empty.";
  if (target === undefined) {
    return `${subject}, and GitHub redirects its address in ${repository} without saying where to. ${otherIssue}`;
  }
  if (Number(target) === issueNumber) {
    return `${subject}, and GitHub redirects its address in ${repository}, so the present name of the repository is needed. Fix: start a new run under that name, or leave closes_issue empty.`;
  }
  return `${subject}, which was moved out of ${repository}. ${otherIssue}`;
}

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
  const noAnswer = (detail, cause) =>
    new Error(
      `closes_issue names #${issueNumber}, but GitHub gave no answer that can be used (${detail}). Fix: start the run again.`,
      { cause },
    );
  const response = await fetchImpl(url, {
    headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
    redirect: "manual",
  }).catch((error) => {
    throw noAnswer(error.cause?.code ?? error.message, error);
  });
  if (response.status >= 500 || isNonJsonErrorPage(response)) {
    throw noAnswer(`HTTP ${response.status}`);
  }
  if (response.status === 301) {
    throw new Error(redirectRefusal(response, issueNumber, repository));
  }
  if (NO_SUCH_ISSUE_STATUSES.has(response.status)) {
    throw new Error(
      `closes_issue names #${issueNumber}, which does not exist in ${repository}. ${REMEDY}`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `Failed to read issue #${issueNumber} from closes_issue (HTTP ${response.status})`,
    );
  }
  const issue = await response.json().catch((error) => {
    throw noAnswer("the answer is not JSON", error);
  });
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
