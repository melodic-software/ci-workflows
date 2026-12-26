import process from "node:process";

import {
  isRestrictedPath,
  normalizeBotBaseLogin,
  TRUSTED_ORG_BOT_BASE_LOGINS,
  WEB_FLOW_USER_ID,
  WEB_FLOW_USER_LOGIN,
} from "#automation-core/code-hosting";

const TRUSTED_CHECKPOINT_BOTS = new Set(TRUSTED_ORG_BOT_BASE_LOGINS);
const SHA_RE = /^[0-9a-f]{40}$/u;
const MAX_COMPARE_FILES = 300;
const AGENT_INSTRUCTION_BASENAMES = new Set([
  "claude.md",
  "agents.md",
  "gemini.md",
  "copilot.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
]);

function isTrustedBotActor(actor) {
  if (!actor || typeof actor !== "object") return false;
  const rawLogin = String(actor.login || "").trim();
  if (!rawLogin) return false;
  const isBot = actor.type === "Bot" || /\[bot\]$/iu.test(rawLogin);
  if (!isBot) return false;
  const base = normalizeBotBaseLogin(rawLogin);
  return base !== "" && TRUSTED_CHECKPOINT_BOTS.has(base);
}

function isTrustedCommitter(actor) {
  if (!actor || typeof actor !== "object") return false;
  if (isTrustedBotActor(actor)) return true;
  const login = String(actor.login || "")
    .trim()
    .toLowerCase();
  if (login !== WEB_FLOW_USER_LOGIN) return false;
  return actor.id === undefined || actor.id === WEB_FLOW_USER_ID;
}

function isVerifiedCheckpointCommit(entry) {
  const verified = entry?.commit?.verification?.verified;
  if (!(typeof verified === "boolean" && verified)) return false;
  return isTrustedBotActor(entry?.author) && isTrustedCommitter(entry?.committer);
}

function isDisallowedCheckpointPath(filePath) {
  if (!filePath) return false;
  if (isRestrictedPath(filePath)) return true;
  const base = filePath.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  return AGENT_INSTRUCTION_BASENAMES.has(base);
}

function findRestrictedCompareFile(files) {
  for (const file of files) {
    const filename = typeof file?.filename === "string" ? file.filename : "";
    const previous = typeof file?.previous_filename === "string" ? file.previous_filename : "";
    if (isDisallowedCheckpointPath(filename)) return filename;
    if (isDisallowedCheckpointPath(previous)) return previous;
  }
  return "";
}

function rejectWipBranch(core, reason) {
  core?.info?.(`Skipping WIP branch resume: ${reason}`);
  core?.setOutput?.("head-sha", "");
  return { sha: "", reason };
}

async function fetchWipBranchSha(github, repo, issueRaw) {
  try {
    const refRes = await github.rest.git.getRef({
      ...repo,
      ref: `heads/automation/issue-${issueRaw}`,
    });
    return String(refRes?.data?.object?.sha ?? "").trim();
  } catch (error) {
    if (error?.status === 404) return "";
    throw new Error(
      `Failed to read automation/issue-${issueRaw} ref (status ${error?.status ?? "unknown"}): ${error?.message || error}`,
    );
  }
}

function validateCheckpointCompare(compare, issueRaw, baseRef) {
  const aheadBy = Number(compare?.ahead_by ?? 0);
  const commits = Array.isArray(compare?.commits) ? compare.commits : [];
  const files = Array.isArray(compare?.files) ? compare.files : [];

  if (aheadBy <= 0 || commits.length === 0) return `branch is not ahead of ${baseRef}`;
  if (aheadBy > commits.length || files.length >= MAX_COMPARE_FILES) {
    return "branch diff exceeds verifiable compare window";
  }

  const expectedPrefix = `wip(automation): checkpoint issue #${issueRaw}`;
  const headHeadline = String(commits.at(-1)?.commit?.message ?? "").split("\n")[0];
  if (!headHeadline.startsWith(expectedPrefix)) {
    return `head commit is not a checkpoint ("${headHeadline}")`;
  }

  const untrusted = commits.find((commit) => !isVerifiedCheckpointCommit(commit));
  if (untrusted) {
    return `commit ${String(untrusted?.sha ?? "").slice(0, 12)} is not a verified trusted automation commit`;
  }

  const restricted = findRestrictedCompareFile(files);
  return restricted ? `existing branch modifies restricted path "${restricted}"` : "";
}

export async function resolveVerifiedWipBranch({ github, context, core, env = process.env }) {
  const issueRaw = String(env.SELECTED_ISSUE ?? "").trim();
  const baseRef = String(env.BASE_SHA || env.DEFAULT_BRANCH || "main").trim();
  if (!/^[1-9][0-9]*$/u.test(issueRaw)) {
    return rejectWipBranch(core, "no selected issue");
  }

  const wipSha = await fetchWipBranchSha(github, context.repo, issueRaw);
  if (!wipSha) {
    return rejectWipBranch(core, `branch automation/issue-${issueRaw} does not exist`);
  }
  if (!SHA_RE.test(wipSha)) {
    return rejectWipBranch(core, `invalid branch SHA "${wipSha}"`);
  }

  const compareRes = await github.rest.repos.compareCommitsWithBasehead({
    ...context.repo,
    basehead: `${baseRef}...${wipSha}`,
  });
  const rejection = validateCheckpointCompare(compareRes?.data, issueRaw, baseRef);
  if (rejection) return rejectWipBranch(core, rejection);

  core?.setOutput?.("head-sha", wipSha);
  return { sha: wipSha, reason: "" };
}
