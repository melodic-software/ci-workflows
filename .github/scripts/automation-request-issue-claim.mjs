import process from "node:process";

import { resolveClaimedWorkItemIds } from "#automation-core/capabilities/work-implementation";
import { asWorkItemId } from "#automation-core/types";

import {
  describeClaim,
  isClaiming,
  listActiveAgentRuns,
  listLinkedBranches,
} from "./automation-issue-claims.mjs";
import { requireTrustedList } from "./automation-issue-hold.mjs";
import { listLinkedOpenPullRequests, withBoundedRetry } from "./automation-work-queue.mjs";

export async function requestIssueClaim({ github, context, core, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new Error("ISSUE_NUMBER must be a positive integer.");
  }
  const { repo } = context;
  const openPullRequests = await listLinkedOpenPullRequests(github, repo, requireTrustedList(env));
  const isOwn = (branch) => branch !== "" && branch === env.OWN_BRANCH;
  const retry = withBoundedRetry;
  const claims = resolveClaimedWorkItemIds(
    openPullRequests.filter(({ headRef }) => !isOwn(headRef)),
    (await listActiveAgentRuns({ github, context, core, retry })).filter(isClaiming),
    `${repo.owner}/${repo.repo}`,
    (await listLinkedBranches({ github, context, issueNumber, retry })).filter(
      ({ name }) => !isOwn(name),
    ),
  );
  const holder = claims.get(asWorkItemId(String(issueNumber)));
  if (holder === undefined) return;
  const refusal = describeClaim(holder, issueNumber, context);
  core.setOutput("refusal", refusal);
  core.setFailed(refusal);
}
