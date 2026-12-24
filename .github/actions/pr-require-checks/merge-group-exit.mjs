import { extractQueueScope, ghGraphql } from "./merge-queue.mjs";

const pullRequestStateQuery = (prNumber) => `query($o: String!, $r: String!) {
  repository(owner: $o, name: $r) {
    pullRequest(number: ${prNumber}) {
      state
      isInMergeQueue
    }
  }
}`;

export const queryPullRequestState = ({ owner, repo, prNumber }) =>
  ghGraphql(pullRequestStateQuery(prNumber), { o: owner, r: repo });

function isReadableQueueWithout(queuePayload, prNumber) {
  const entries = queuePayload?.data?.repository?.mergeQueue?.entries;
  if (!Array.isArray(entries?.nodes)) return false;
  if (entries.nodes.some((node) => node?.pullRequest?.number === prNumber)) return false;
  const withEntry = {
    totalCount: entries.totalCount + 1,
    nodes: [...entries.nodes, { position: 1, pullRequest: { number: prNumber } }],
  };
  return (
    extractQueueScope(
      { ...queuePayload, data: { repository: { mergeQueue: { entries: withEntry } } } },
      prNumber,
    ) !== null
  );
}

function readState(gh, pullRequest) {
  try {
    const answer = gh.queryPullRequestState(pullRequest);
    return (answer?.errors?.length ?? 0) > 0 ? null : answer?.data?.repository?.pullRequest;
  } catch {
    return null;
  }
}

function findExit({ gh, queuePayload, owner, repo, prNumber }) {
  if (!isReadableQueueWithout(queuePayload, prNumber)) return null;
  const { state, isInMergeQueue } = readState(gh, { owner, repo, prNumber }) ?? {};
  if (typeof state !== "string" || typeof isInMergeQueue !== "boolean") return null;
  const isMerged = state === "MERGED";
  if (isInMergeQueue && !isMerged) return null;
  return isMerged ? "is already merged" : "is no longer in the merge queue";
}

export function requireMergeGroupExit({ branch, ...entry }) {
  const own = `#${entry.prNumber}`;
  const exit = findExit(entry);
  if (exit === null) {
    throw new Error(
      `the merge queue of '${branch}' could not be validated for ${own}: GitHub's answer was incomplete or did not list ${own} exactly once, and GitHub did not confirm that ${own} is merged or out of the queue. Fix: add ${own} to the merge queue again; that starts a new run, which reads the queue again. Not a fix: removing this check or merging without the queue.`,
    );
  }
  return `${own} ${exit}, so this merge group has nothing left to hold back.`;
}
