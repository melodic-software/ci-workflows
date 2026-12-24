import { ghGraphql, readQueueNodes } from "./merge-queue.mjs";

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

const fail = (branch, own, cause) => {
  throw new Error(
    `the merge queue of '${branch}' could not be validated for ${own}: ${cause}. Fix: if ${own} is still open and not in the merge queue, add it to the queue again; that starts a new run. If ${own} is already merged or queued again, this run needs no fix. Not a fix: removing this check or merging without the queue.`,
  );
};

const describeErrors = (answer) =>
  answer?.errors?.length > 0 ? ` (${answer.errors.map(({ message }) => message).join("; ")})` : "";

function readState(answer) {
  if (answer?.errors?.length > 0) return null;
  const { state, isInMergeQueue } = answer?.data?.repository?.pullRequest ?? {};
  if (typeof state !== "string" || typeof isInMergeQueue !== "boolean") return null;
  return { isMerged: state === "MERGED", isInMergeQueue };
}

export function requireMergeGroupExit({ gh, queuePayload, owner, repo, branch, prNumber }) {
  const own = `#${prNumber}`;
  const nodes = readQueueNodes(queuePayload);
  if (nodes === null) {
    fail(branch, own, `GitHub did not return the complete queue${describeErrors(queuePayload)}`);
  }
  if (nodes.some(({ pullRequest }) => pullRequest.number === prNumber)) {
    fail(branch, own, `the queue lists ${own} more than once`);
  }
  const answer = gh.queryPullRequestState({ owner, repo, prNumber });
  const exit = readState(answer);
  if (exit === null) {
    fail(
      branch,
      own,
      `the queue does not list ${own}, and GitHub did not say whether it is merged or queued${describeErrors(answer)}`,
    );
  }
  if (exit.isInMergeQueue && !exit.isMerged) {
    fail(branch, own, `${own} left the queue and was queued again`);
  }
  const reason = exit.isMerged ? "is already merged" : "is no longer in the merge queue";
  return `${own} ${reason}, so this merge group has nothing left to hold back.`;
}
