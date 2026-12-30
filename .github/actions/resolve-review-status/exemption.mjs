// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";

import { WEB_FLOW_USER_ID } from "#automation-core/code-hosting";

import { evaluateExemptBot } from "../_review-verdict/verdict-schema.mjs";
import { loadTrustedList, STANDARDS_LIST_PATH } from "../check-trusted-trigger/trusted-actors.mjs";
import { readReviewNeed } from "../resolve-pr-review-trigger/dependabot-review.mjs";
import { readAll } from "../resolve-pr-review-trigger/eligibility.mjs";
import { STANDARDS_POLICY_PATH } from "../resolve-pr-review-trigger/resolve.mjs";
import {
  standardsSyncNeedsReview,
  UNREVIEWED_SYNC_STATUSES,
} from "../resolve-pr-review-trigger/standards-sync-review.mjs";

/** @import { Exemption, Policy, PullReader } from "./types.ts" */
/** @import { ChangedFile, PullCommit } from "../automerge-dependabot/types.ts" */

const MANAGED_PATHS = "distribution/dest-paths.json";

/** @type {Policy} */
export const POLICY = JSON.parse(readFileSync(new URL("policy.json", import.meta.url), "utf8"));

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** @param {Pick<PullReader, "standardsDir" | "repository">} params */
function readManagedPaths({ standardsDir, repository }) {
  /** @type {{ targets: Record<string, string[]> }} */
  const { targets } = JSON.parse(readFileSync(path.join(standardsDir, MANAGED_PATHS), "utf8"));
  const paths = targets[repository.toLowerCase()] ?? [];
  return {
    statuses: UNREVIEWED_SYNC_STATUSES,
    filePatterns: paths.map((file) => `^${escapeRegExp(file)}$`),
  };
}

/** @param {PullReader & { login: string, exemption: Exemption }} params */
async function changesOnlyAllowedFiles({ login, exemption, ...params }) {
  const { request, repository, standardsDir, pull } = params;
  const { allowsManagedPaths, allowsOwnCommits, fileRules = [], ...branchRule } = exemption;
  const userId = loadTrustedList(path.join(standardsDir, STANDARDS_LIST_PATH)).logins.get(login);
  if (userId === undefined) return false;
  const route = `/repos/${repository}/pulls/${pull.number}`;
  /** @type {PullCommit[]} */
  const commits = await readAll(request, `${route}/commits`);
  /** @type {ChangedFile[]} */
  const files = await readAll(request, `${route}/files`);
  const rule = {
    ...branchRule,
    login,
    userId,
    allowedCommitterIds: allowsOwnCommits ? [WEB_FLOW_USER_ID, userId] : [WEB_FLOW_USER_ID],
    fileRules: allowsManagedPaths ? [...fileRules, readManagedPaths(params)] : fileRules,
  };
  return (
    evaluateExemptBot({ rule, pr: pull, commits, files, headSha: pull.head.sha, repository }) &&
    !(
      allowsManagedPaths &&
      (await standardsSyncNeedsReview({ ...params, pullRequest: pull, files }))
    )
  );
}

/** @param {PullReader} params */
async function mergesWithoutReview({ request, repository, standardsDir, pull }) {
  const policyText = readFileSync(path.join(standardsDir, STANDARDS_POLICY_PATH), "utf8");
  const { left } = await readReviewNeed({ request, repository, pr: pull, policyText });
  return left === "";
}

/**
 * The reason why this pull request needs no review, or an empty string.
 * @param {PullReader} params
 */
export async function findExemption(params) {
  const login = params.pull.user?.login ?? "";
  const exemption = Object.hasOwn(POLICY.exemptions, login) ? POLICY.exemptions[login] : undefined;
  if (!exemption) return "";
  const isExempt = exemption.followsDependabotPolicy
    ? await mergesWithoutReview(params)
    : await changesOnlyAllowedFiles({ ...params, login, exemption });
  return isExempt ? exemption.label : "";
}
