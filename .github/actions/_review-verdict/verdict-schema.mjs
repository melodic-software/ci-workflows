// @ts-check
import { isPlainObject, isPositiveInt } from "./merge-queue.mjs";

/** @import { ExemptBot, BotEnvelope, BotReview, MatchesCommitRule } from "./types.ts" */
/** @import { ChangedFile } from "../automerge-dependabot/types.ts" */

/** @param {Partial<ChangedFile>[]} files @param {ExemptBot["fileRules"]} fileRules */
function matchesFileRules(files, fileRules) {
  if (!Array.isArray(fileRules) || fileRules.length === 0) return false;
  return files.every((file) =>
    fileRules.some((rule) => {
      /** @type {(string | undefined)[] | undefined} */
      const statuses = rule.statuses;
      if (Array.isArray(statuses) && statuses.length > 0 && !statuses.includes(file.status)) {
        return false;
      }
      return (rule.filePatterns ?? []).some((pat) =>
        new RegExp(pat, "u").test(String(file.filename ?? "")),
      );
    }),
  );
}

/** @type {MatchesCommitRule} */
function matchesCommitRule(commit, rule, allowedCommitters, requireVerified) {
  const authorOk = commit.author?.id === rule.userId && commit.author?.login === rule.login;
  const committerOk = allowedCommitters.has(commit.committer?.id);
  const sigOk =
    !requireVerified ||
    (Boolean(commit.commit?.verification?.verified) &&
      commit.commit?.verification?.reason === "valid");
  return authorOk && committerOk && sigOk;
}

/** @param {BotEnvelope} params */
function matchesPrEnvelope({ rule, pr, commits, headSha, repository }) {
  if (pr.user?.login !== rule.login || pr.user?.id !== rule.userId) {
    return false;
  }
  const headRef = String(pr.head?.ref ?? "");
  if (rule.branchExact && headRef !== rule.branchExact) return false;
  if (rule.branchPrefix && !headRef.startsWith(rule.branchPrefix)) return false;
  if (pr.head?.sha !== headSha || pr.head?.repo?.full_name !== repository) {
    return false;
  }
  return (
    isPositiveInt(pr.commits) && commits.length === pr.commits && commits.at(-1)?.sha === headSha
  );
}

/** @param {BotReview} params */
export function evaluateExemptBot({ rule, pr, commits, files, headSha, repository }) {
  if (
    !isPlainObject(rule) ||
    !isPlainObject(pr) ||
    !Array.isArray(commits) ||
    !Array.isArray(files)
  ) {
    return false;
  }
  if (!matchesPrEnvelope({ rule, pr, commits, headSha, repository })) {
    return false;
  }
  const allowedCommitters = new Set(rule.allowedCommitterIds ?? [rule.userId]);
  const requireVerified = Boolean(rule.requireVerifiedCommits ?? true);
  if (!commits.every((c) => matchesCommitRule(c, rule, allowedCommitters, requireVerified))) {
    return false;
  }
  if (!isPositiveInt(pr.changed_files) || files.length !== pr.changed_files) {
    return false;
  }
  const headRef = String(pr.head?.ref ?? "");
  const fileRules = rule.branchFileRules?.[headRef] ?? rule.fileRules;
  return matchesFileRules(files, fileRules);
}
