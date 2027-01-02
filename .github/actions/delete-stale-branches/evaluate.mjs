import { pages } from "../_shared/github-rest.mjs";
import { laneIssue, lastPull } from "./rules.mjs";

export const refPath = (name) => name.split("/").map(encodeURIComponent).join("/");

const keep = (reason, about = {}) => ({ verdict: "keep", reason, ...about });
const report = (reason, about = {}) => ({ verdict: "report", reason, ...about });

async function findOpenIssue(call, { repo }, { issue, pr, label }) {
  const read = await call("GET", `/repos/${repo}/issues/${issue}`);
  if (!read) return report(`${label} could not be read`, { issue, pr });
  return read.state === "closed" ? null : keep(`${label} is open`, { issue, pr });
}

const LINKED_ISSUES_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } }
    }
  }
}`;

async function readLinkedIssues(call, { repo }, number) {
  const [owner, name] = repo.split("/");
  const answer = await call("POST", "/graphql", {
    query: LINKED_ISSUES_QUERY,
    variables: { owner, name, number },
  });
  const linked = answer.data.repository?.pullRequest?.closingIssuesReferences;
  if (!linked || linked.totalCount !== linked.nodes.length)
    throw new Error(`the linked issues of #${number} could not all be read`);
  return linked.nodes
    .filter(({ repository }) => repository.nameWithOwner.toLowerCase() === repo.toLowerCase())
    .map((issue) => issue.number);
}

async function checkIssues(call, context, name, pull) {
  const pr = pull?.number ?? null;
  const issue = laneIssue(name);
  if (issue) {
    const blocker = await findOpenIssue(call, context, { issue, pr, label: "its issue" });
    return { blocker, issue };
  }
  if (!pull) return { blocker: report("never had a pull request") };
  const linked = await readLinkedIssues(call, context, pr);
  for (const number of linked) {
    const label = `linked issue #${number}`;
    const blocker = await findOpenIssue(call, context, { issue: number, pr, label });
    if (blocker) return { blocker };
  }
  return { blocker: null, issue: linked[0] ?? null };
}

async function checkMergedTip(call, { repo, defaultBranch }, sha, about) {
  const compare = await call(
    "GET",
    `/repos/${repo}/compare/${encodeURIComponent(defaultBranch)}...${encodeURIComponent(sha)}`,
  );
  if (!Number.isSafeInteger(compare?.ahead_by))
    return report("its commits ahead of the default branch could not be read", about);
  return compare.ahead_by > 0
    ? report(`merged, then ${compare.ahead_by} commit(s) ahead of ${defaultBranch}`, about)
    : null;
}

async function chooseRule(call, context, { sha, pull, about }) {
  if (!pull) return { blocker: null, rule: "lane-issue-closed" };
  const tipMoved = pull.head?.sha !== sha;
  if (pull.merged_at && tipMoved) {
    const blocker = await checkMergedTip(call, context, sha, about);
    return { blocker, rule: "pr-merged-no-commits-ahead" };
  }
  if (pull.merged_at) return { blocker: null, rule: "pr-merged" };
  return {
    blocker: tipMoved ? report("pull request closed unmerged, then the tip moved", about) : null,
    rule: "pr-closed",
  };
}

export async function evaluate(call, context, branch) {
  const { repo, owner } = context;
  const { name, sha } = branch;
  if (branch.protected) return keep("protected");
  const pulls = await pages(
    call,
    `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${name}`)}`,
  );
  const openPull = pulls.find((p) => p.state === "open");
  if (openPull) return keep("open pull request", { pr: openPull.number });

  const pull = lastPull(pulls);
  const { blocker: issueBlocker, issue } = await checkIssues(call, context, name, pull);
  if (issueBlocker) return issueBlocker;
  const about = { issue, pr: pull?.number ?? null };
  const { blocker, rule } = await chooseRule(call, context, { sha, pull, about });
  if (blocker) return blocker;

  const rules = await call("GET", `/repos/${repo}/rules/branches/${refPath(name)}`);
  if (!Array.isArray(rules)) return report("the rules for it could not be read", about);
  if (rules.length > 0) return keep("a ruleset applies to it", about);
  return { verdict: "delete", rule, ...about };
}
