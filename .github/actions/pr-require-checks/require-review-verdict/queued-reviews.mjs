// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core/code-hosting";

import { readQueuedPulls } from "../../_review-verdict/queued-pulls.mjs";
import {
  evaluateExemptBot,
  verifyMergeGroupEntries,
} from "../../_review-verdict/verify-verdict.mjs";
import {
  loadTrustedList,
  STANDARDS_LIST_PATH,
} from "../../check-trusted-trigger/trusted-actors.mjs";
import { readReviewNeed } from "../../resolve-pr-review-trigger/dependabot-review.mjs";
import { isStandardsSyncBotPr, readAll } from "../../resolve-pr-review-trigger/eligibility.mjs";
import { STANDARDS_POLICY_PATH } from "../../resolve-pr-review-trigger/resolve.mjs";
import { standardsSyncNeedsReview } from "../../resolve-pr-review-trigger/standards-sync-review.mjs";

/** @import { Context } from "../../_review-verdict/types.ts" */
/** @import { DependabotPull, Reader } from "../../resolve-pr-review-trigger/types.ts" */
/** @import { ChangedFile, PullCommit } from "../../automerge-dependabot/types.ts" */
/** @typedef {DependabotPull & { changed_files: number }} Pull */
/** @typedef {Reader & { standardsDir: string, pull: Pull }} PullReader */

const MANAGED_PATHS = "distribution/dest-paths.json";
// Why: a sync also moves these files, which each repository owns, so the managed paths leave them out.
const MOVED_BY_SYNC = [".github/workflows/actions.lock", "shared-files.json", "shared-files.mjs"];

const FIX =
  "Fix: if the review still runs, wait for it. If it failed, correct what it found and push. If none ran, it was cancelled, or a hold label was removed after it, a trusted person runs the review workflow by hand with the number of the pull request. When the review has passed, add the pull request to the merge queue again. Not a fix: merging without the queue.";

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** @param {string} standardsDir @param {string} repository */
function readManagedPaths(standardsDir, repository) {
  /** @type {{ targets: Record<string, string[]> }} */
  const { targets } = JSON.parse(readFileSync(path.join(standardsDir, MANAGED_PATHS), "utf8"));
  return targets[repository.toLowerCase()] ?? [];
}

/** @param {PullReader} params */
async function isUnreviewedSync({ request, repository, standardsDir, pull }) {
  const login = pull.user?.login ?? "";
  const headRef = pull.head.ref ?? "";
  if (!isStandardsSyncBotPr({ senderLogin: login, authorLogin: login, headRef })) return false;
  const route = `/repos/${repository}/pulls/${pull.number}`;
  /** @type {PullCommit[]} */
  const commits = await readAll(request, `${route}/commits`);
  /** @type {ChangedFile[]} */
  const files = await readAll(request, `${route}/files`);
  const { logins } = loadTrustedList(path.join(standardsDir, STANDARDS_LIST_PATH));
  const paths = [...readManagedPaths(standardsDir, repository), ...MOVED_BY_SYNC];
  const rule = {
    login,
    userId: logins.get(login),
    branchExact: headRef,
    allowedCommitterIds: [WEB_FLOW_USER_ID],
    fileRules: [
      {
        statuses: ["added", "modified"],
        filePatterns: paths.map((file) => `^${escapeRegExp(file)}$`),
      },
    ],
  };
  return (
    evaluateExemptBot({ rule, pr: pull, commits, files, headSha: pull.head.sha, repository }) &&
    !(await standardsSyncNeedsReview({ request, repository, pullRequest: pull }))
  );
}

/** @param {PullReader} params */
async function mergesWithoutReview({ request, repository, standardsDir, pull }) {
  if (pull.user?.id !== DEPENDABOT_USER_ID) return false;
  const policyText = readFileSync(path.join(standardsDir, STANDARDS_POLICY_PATH), "utf8");
  const { left } = await readReviewNeed({ request, repository, pr: pull, policyText });
  return left === "";
}

/** @param {PullReader} params */
async function findExemption(params) {
  if (await isUnreviewedSync(params)) return "standards sync pull request";
  if (await mergesWithoutReview(params)) return "Dependabot update that merges without a review";
  return "";
}

/**
 * Verify the merge group of a repository whose reviews start after its checks. A pull request that
 * the shared review trigger leaves out needs no review, if its author, commits and files prove it.
 * @param {Context & Pick<Reader, "request"> & { eventName: string, checkOutStandards: () => string }} params
 */
export async function verifyQueuedReviews({ gh, options, eventName, request, checkOutStandards }) {
  if (eventName !== "merge_group") {
    throw new Error(
      `review-event workflow_run needs a merge_group event, not ${eventName}: the review starts when this check ends, so each would wait for the other`,
    );
  }
  if (options.trustedActorsFile) {
    throw new Error(
      "trusted-actors-file has no effect with review-event workflow_run, which always reads the list of melodic-software/standards. Fix: remove the option",
    );
  }
  const queued = readQueuedPulls({ gh, options });
  if ("left" in queued) return queued.left;
  const { repository } = options;
  const standardsDir = checkOutStandards();
  const exemptions = new Map();
  for (const { prNumber } of queued.queueEntries) {
    const response = await request(`/repos/${repository}/pulls/${prNumber}`);
    /** @type {Pull} */
    const pull = await response.json();
    const reason = await findExemption({ request, repository, standardsDir, pull });
    if (reason) exemptions.set(pull.head.sha, reason);
  }
  const trustedActorsFile = path.join(standardsDir, STANDARDS_LIST_PATH);
  try {
    return verifyMergeGroupEntries({
      gh,
      options: { ...options, trustedActorsFile, defaultBranchRunsOnly: true },
      eventName,
      ...queued,
      exemptions,
    });
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}. ${FIX}`, { cause: error });
  }
}
