import { pages } from "../_shared/github-rest.mjs";
import { inRepository, readLinkedIssues } from "../_shared/linked-references.mjs";
import { lastPull } from "./rules.mjs";

export const refPath = (name) => name.split("/").map(encodeURIComponent).join("/");

const keep = (reason, about = {}) => ({ verdict: "keep", reason, ...about });
const report = (reason, about = {}) => ({ verdict: "report", reason, ...about });

async function readPullIssues(call, repo, pull) {
  const ask = async (query, variables) =>
    (await call("POST", "/graphql", { query, variables })).data;
  const links = await readLinkedIssues(ask, [pull.node_id]);
  return inRepository(links.get(pull.node_id), repo);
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
  if (!pull) return report("never had a pull request");
  const linked = await readPullIssues(call, repo, pull);
  const open = linked.find(({ state }) => state === "OPEN");
  if (open)
    return keep(`linked issue #${open.number} is open`, { issue: open.number, pr: pull.number });
  const about = { issue: linked[0]?.number ?? null, pr: pull.number };
  const { blocker, rule } = await chooseRule(call, context, { sha, pull, about });
  if (blocker) return blocker;

  const rules = await call("GET", `/repos/${repo}/rules/branches/${refPath(name)}`);
  if (!Array.isArray(rules)) return report("the rules for it could not be read", about);
  if (rules.length > 0) return keep("a ruleset applies to it", about);
  return { verdict: "delete", rule, ...about };
}
