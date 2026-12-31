import { parseClosesIssue } from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";
const NO_SUCH_ISSUE_STATUSES = new Set([404, 410]);
const REMEDY = "Fix: enter the number of an existing issue, or leave closes_issue empty.";
const ISSUE_NUMBER_IN_ADDRESS = /\/issues\/(\d+)$/u;

function noAnswerError(issueNumber, answer, cause) {
  return new Error(
    `closes_issue names #${issueNumber}, but GitHub gave no ${answer}. Fix: start the run again.`,
    { cause },
  );
}

function connectionError(issueNumber, error) {
  return noAnswerError(issueNumber, `answer (${error.cause?.code ?? error.message})`, error);
}

function redirectRefusal({ issueNumber, repository, location }) {
  const redirectedNumber = ISSUE_NUMBER_IN_ADDRESS.exec(location ?? "")?.[1];
  const redirected = `closes_issue names #${issueNumber}, but GitHub redirects its address in ${repository}`;
  if (redirectedNumber === undefined) {
    return new Error(
      `${redirected} to one without an issue number. Fix: check the repository name and the issue number, or leave closes_issue empty.`,
    );
  }
  if (Number(redirectedNumber) === issueNumber) {
    return new Error(
      `${redirected}, so the repository probably has a new name. Fix: start a new run that uses the present name of the repository.`,
    );
  }
  return new Error(
    `closes_issue names #${issueNumber}, which was moved out of ${repository}. Fix: enter the number of an issue in this repository, or leave closes_issue empty.`,
  );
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
  let response;
  try {
    response = await fetchImpl(url, {
      headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
      redirect: "manual",
    });
  } catch (error) {
    throw connectionError(issueNumber, error);
  }
  if (response.status === 301) {
    const location = response.headers.get("location");
    throw redirectRefusal({ issueNumber, repository, location });
  }
  const isErrorPage =
    !response.ok && response.headers?.get("content-type")?.startsWith("text/html");
  if (response.status >= 500 || isErrorPage) {
    throw noAnswerError(issueNumber, `usable answer (HTTP ${response.status})`);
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
  let issue;
  try {
    issue = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw noAnswerError(issueNumber, "usable answer (the answer is not JSON)", error);
    }
    throw connectionError(issueNumber, error);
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
