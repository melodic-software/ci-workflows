// @ts-check
import { requireMergeGroupExit } from "./merge-group-exit.mjs";
import { parseMergeGroupRef } from "./merge-queue.mjs";
import { extractMergeQueuePrs } from "./verdict-schema.mjs";

/** @import { Context } from "./types.ts" */

/**
 * The pull requests of this merge group, or the result when its own pull request has left the queue.
 * @param {Context} params
 */
export function readQueuedPulls({ gh, options }) {
  const parsedRef = parseMergeGroupRef(options.githubRef);
  if (!parsedRef) {
    throw new Error(`cannot read pull request number from merge-group ref '${options.githubRef}'`);
  }
  const [owner, repo] = options.repository.split("/");
  const queueRaw = gh.queryMergeQueue({
    o: owner,
    r: repo,
    b: parsedRef.branch,
  });
  const queueEntries = extractMergeQueuePrs(queueRaw, parsedRef.ownPr);
  if (!queueEntries) {
    const notice = requireMergeGroupExit({
      gh,
      queuePayload: queueRaw,
      owner,
      repo,
      branch: parsedRef.branch,
      prNumber: parsedRef.ownPr,
    });
    return { left: { verdict: "exempt", provenance: "exempt:not-queued", runUrl: "", notice } };
  }
  return { parsedRef, queueEntries };
}
