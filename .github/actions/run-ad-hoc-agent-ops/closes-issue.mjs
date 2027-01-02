import { parseClosesIssue } from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";
const NO_SUCH_ISSUE_STATUSES = new Set([404, 410]);
const REMEDY = "Fix: enter the number of an existing issue, or leave closes_issue empty.";
const ISSUE_NUMBER_IN_ADDRESS = /\/issues\/(\d+)$/u;
const WRITER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const CLOSING_PULL_REQUESTS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issue(number: $number) { closedByPullRequestsReferences(first: 100) {
    nodes { number state isCrossRepository authorAssociation headRefName repository { nameWithOwner } }
  } } }
}`;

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

async function findClosingPullRequest({ apiUrl, token, repository, closesIssue, ownBranch }) {
  const [owner, repo] = repository.split("/");
  const variables = { owner, repo, number: Number(closesIssue) };
  const response = await fetch(`${apiUrl.replace(/\/$/u, "")}/graphql`, {
    method: "POST",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({ query: CLOSING_PULL_REQUESTS_QUERY, variables }),
  });
  const answer = response.ok ? await response.json() : undefined;
  const pulls = answer?.data?.repository?.issue?.closedByPullRequestsReferences?.nodes;
  if (!pulls) {
    throw noAnswerError(closesIssue, `list of its pull requests (HTTP ${response.status})`);
  }
  const isOther = ({ isCrossRepository, authorAssociation, headRefName }) =>
    isCrossRepository ? WRITER_ASSOCIATIONS.has(authorAssociation) : headRefName !== ownBranch;
  return pulls.find(
    (pull) =>
      pull?.state === "OPEN" && pull.repository.nameWithOwner === repository && isOther(pull),
  )?.number;
}

export async function findIssueRefusal({ closesIssue, issueOfTurn, ...request }) {
  if (closesIssue === "") return "";
  if (issueOfTurn !== closesIssue) {
    return `issue-without-turn: the run took no turn for #${closesIssue}, so another agent may work on it. Fix: enter the plain number ${closesIssue} in the input closes_issue of the workflow that starts the run.`;
  }
  const holder = await findClosingPullRequest({ closesIssue, ...request });
  return holder
    ? `issue-has-pull-request: the open pull request #${holder} closes #${closesIssue} already. Fix: continue in #${holder}, or close it and start the run again.`
    : "";
}
