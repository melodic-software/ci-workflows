import { spawnSync } from "node:child_process";

import { isBaseBranchReviewEvent, REVIEW_CALLER_PATH } from "#automation-core";
import { GITHUB_MAX_PAGE_SIZE } from "#automation-core/code-hosting";

import {
  classifyBaseCallers,
  classifyCallerWorkflow,
  DEFAULT_WORKFLOWS_REPOSITORY,
  LOCAL_CALLER_TRUST_PATHS,
} from "./automation-pr-review-caller.mjs";

const SHA_RE = /^[0-9a-f]{40}$/u;

function ensureCommit(git, sha) {
  if (git("cat-file", "-e", `${sha}^{commit}`).status !== 0) {
    git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "origin", sha);
  }
}

const isAncestor = (git, ancestorSha, headSha) =>
  git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0;

const deepen = (git, sha) =>
  git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--deepen=50", "origin", sha);

export function ensureCommitAndCheckAncestor(cwd, gitEnv, ancestorSha, headSha) {
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  ensureCommit(git, ancestorSha);
  if (isAncestor(git, ancestorSha, headSha)) return true;
  deepen(git, headSha);
  return isAncestor(git, ancestorSha, headSha);
}

function isOnBase({ cwd, gitEnv, git, run, baseSha }) {
  const env = { ...gitEnv, GIT_NO_LAZY_FETCH: "1" };
  const localGit = (...args) => spawnSync("git", args, { cwd, env, encoding: "utf8" });
  ensureCommit(git, baseSha);
  if (isAncestor(localGit, run.head_sha, baseSha)) return true;
  deepen(git, baseSha);
  return isAncestor(localGit, run.head_sha, baseSha);
}

const PULL_BASE_HISTORY = `query($owner: String!, $repo: String!, $number: Int!, $head: String!, $baseTag: String!) {
  repository(owner: $owner, name: $repo) {
    baseTag: ref(qualifiedName: $baseTag) { id }
    pullRequest(number: $number) {
      headRefName
      baseRef { target { oid } }
      baseRefName
      baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes { __typename }
      }
    }
    pullRequests(headRefName: $head, first: ${GITHUB_MAX_PAGE_SIZE}) {
      pageInfo { hasNextPage }
      nodes {
        number
        baseRefName
        isCrossRepository
        baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
          nodes { __typename }
        }
      }
    }
  }
}`;
const PULL_HEAD_AND_BASE = `query($owner: String!, $repo: String!, $number: Int!, $baseTag: String!) {
  repository(owner: $owner, name: $repo) {
    baseTag: ref(qualifiedName: $baseTag) { id }
    pullRequest(number: $number) {
      headRefName
      baseRef { target { oid } }
      baseRefName
      baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes { __typename }
      }
    }
  }
}`;
const SAME_BRANCH_PULLS = `query($owner: String!, $repo: String!, $head: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(headRefName: $head, first: ${GITHUB_MAX_PAGE_SIZE}) {
      pageInfo { hasNextPage }
      nodes {
        number
        baseRefName
        isCrossRepository
        baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
          nodes { __typename }
        }
      }
    }
  }
}`;

async function queryBaseHistory({ github, repo, prNumber, headRef, stagedHeadRef, baseRef }) {
  const variables = {
    owner: repo.owner,
    repo: repo.repo,
    number: prNumber,
    baseTag: `refs/tags/${baseRef}`,
  };
  const head = headRef || stagedHeadRef;
  const data = head
    ? await github.graphql(PULL_BASE_HISTORY, { ...variables, head })
    : await github.graphql(PULL_HEAD_AND_BASE, variables);
  const { pullRequest: pull, pullRequests: sameBranch, baseTag } = data?.repository ?? {};
  if (headRef || !pull?.headRefName || pull.headRefName === head) {
    return { pull, sameBranch, baseTag };
  }
  const branchData = await github.graphql(SAME_BRANCH_PULLS, {
    owner: repo.owner,
    repo: repo.repo,
    head: pull.headRefName,
  });
  return { pull, sameBranch: branchData?.repository?.pullRequests, baseTag };
}

function hasOtherBasePr(entry, baseRef) {
  if (entry?.isCrossRepository) return false;
  if (entry?.baseRefName !== baseRef) return true;
  return !Array.isArray(entry?.baseChanges?.nodes) || entry.baseChanges.nodes.length > 0;
}

export async function hasCleanBaseHistory(params) {
  const { github, prNumber, headRef, baseRef, core } = params;
  const skip = (reason) => {
    core?.info?.(`Skipped prior review state: ${reason}`);
    return { ok: false, headRef: "" };
  };
  if (!baseRef || !Number.isInteger(prNumber) || prNumber <= 0) {
    return skip("pull request metadata is incomplete");
  }
  if (typeof github?.graphql !== "function") {
    return skip("GraphQL client is unavailable to verify base history");
  }
  const { pull, sameBranch, baseTag } = await queryBaseHistory(params);
  const resolvedHeadRef = pull?.headRefName || "";
  if (
    !resolvedHeadRef ||
    (headRef && resolvedHeadRef !== headRef) ||
    pull.baseRefName !== baseRef
  ) {
    return skip("pull request head/base did not match live metadata");
  }
  if (!Array.isArray(pull.baseChanges?.nodes) || pull.baseChanges.nodes.length > 0) {
    return skip("pull request changed its base branch");
  }
  if (!Array.isArray(sameBranch?.nodes) || sameBranch.pageInfo?.hasNextPage) {
    return skip("same-branch pull request history could not be read completely");
  }
  const badIndex = sameBranch.nodes.findIndex((entry) => hasOtherBasePr(entry, baseRef));
  if (badIndex !== -1) {
    const other = sameBranch.nodes[badIndex];
    return skip(
      `#${other?.number ?? "unknown"} from branch ${resolvedHeadRef} targeted or changed another base branch`,
    );
  }
  const tip = pull.baseRef?.target?.oid;
  return { ok: true, headRef: resolvedHeadRef, tip: SHA_RE.test(tip) ? tip : "", baseTag };
}

function readReviewCallerAt(git, commit) {
  ensureCommit(git, commit);
  const caller = git("show", `${commit}:${REVIEW_CALLER_PATH}`);
  return caller.status === 0 ? caller.stdout : null;
}

function hasNoBaseTag(git, baseRef, baseTag) {
  if (git("show-ref", "--verify", "--quiet", `refs/tags/${baseRef}`).status === 0) {
    return false;
  }
  if (baseTag !== undefined) return baseTag === null;
  const remote = git("ls-remote", "--exit-code", "origin", `refs/tags/${baseRef}`);
  return remote.status === 2;
}

function isTrustedBaseBranchRun(params) {
  const { git, run, mergeBase, baseSha, baseRef, baseTag, workflowsRepository } = params;
  if (!baseRef || !SHA_RE.test(String(run.head_sha || ""))) return false;
  if (!hasNoBaseTag(git, baseRef, baseTag) || !isOnBase(params)) return false;
  const [runTree, mergeBaseTree, baseTipTree] = [run.head_sha, mergeBase, baseSha].map((commit) =>
    git("ls-tree", commit, "--", REVIEW_CALLER_PATH),
  );
  if (runTree.status !== 0 || !runTree.stdout.trim()) return false;
  const matchesBaseCaller =
    (mergeBaseTree.status === 0 && runTree.stdout === mergeBaseTree.stdout) ||
    (baseTipTree.status === 0 && runTree.stdout === baseTipTree.stdout);
  if (!matchesBaseCaller) return false;
  const caller = readReviewCallerAt(git, run.head_sha);
  return caller !== null && classifyCallerWorkflow(caller, workflowsRepository) !== "unsafe";
}

export function hasReviewWorkflowOfBase({
  cwd,
  gitEnv,
  run,
  mergeBase,
  baseSha,
  baseRef = "",
  workflowsRepository = DEFAULT_WORKFLOWS_REPOSITORY,
  baseTag,
}) {
  if (!mergeBase || !baseSha) return false;
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  if (isBaseBranchReviewEvent(run.event)) {
    return isTrustedBaseBranchRun({
      cwd,
      gitEnv,
      git,
      run,
      mergeBase,
      baseSha,
      baseRef,
      workflowsRepository,
      baseTag,
    });
  }
  ensureCommit(git, run.head_sha);
  ensureCommit(git, mergeBase);
  const [own, base] = [run.head_sha, mergeBase].map((commit) =>
    git("ls-tree", commit, "--", REVIEW_CALLER_PATH),
  );
  if (own.status !== 0 || base.status !== 0 || own.stdout !== base.stdout || !base.stdout.trim()) {
    return false;
  }
  const worst = classifyBaseCallers(
    (commit) => readReviewCallerAt(git, commit),
    mergeBase,
    baseSha,
    workflowsRepository,
  );
  if (worst === "unsafe") return false;
  if (worst === "remote") return true;
  const [ownTree, baseTree] = [run.head_sha, mergeBase].map((commit) =>
    git("ls-tree", commit, "--", ...LOCAL_CALLER_TRUST_PATHS),
  );
  return ownTree.status === 0 && baseTree.status === 0 && ownTree.stdout === baseTree.stdout;
}
