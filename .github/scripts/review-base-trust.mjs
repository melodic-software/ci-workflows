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

export function ensureCommitAndCheckAncestor(cwd, gitEnv, ancestorSha, headSha) {
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  ensureCommit(git, ancestorSha);
  if (git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0) {
    return true;
  }
  git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--deepen=50", "origin", headSha);
  return git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0;
}

const PULL_BASE_HISTORY = `query($owner: String!, $repo: String!, $number: Int!, $head: String!) {
  repository(owner: $owner, name: $repo) {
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
const PULL_HEAD_AND_BASE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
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

async function queryBaseHistory(github, repo, prNumber, headRef) {
  if (headRef) {
    const data = await github.graphql(PULL_BASE_HISTORY, {
      owner: repo.owner,
      repo: repo.repo,
      number: prNumber,
      head: headRef,
    });
    return {
      pull: data?.repository?.pullRequest,
      sameBranch: data?.repository?.pullRequests,
    };
  }
  const pullData = await github.graphql(PULL_HEAD_AND_BASE, {
    owner: repo.owner,
    repo: repo.repo,
    number: prNumber,
  });
  const pull = pullData?.repository?.pullRequest;
  if (!pull?.headRefName) return { pull, sameBranch: null };
  const branchData = await github.graphql(SAME_BRANCH_PULLS, {
    owner: repo.owner,
    repo: repo.repo,
    head: pull.headRefName,
  });
  return { pull, sameBranch: branchData?.repository?.pullRequests };
}

function hasOtherBasePr(entry, baseRef) {
  if (entry?.isCrossRepository) return false;
  if (entry?.baseRefName !== baseRef) return true;
  return !Array.isArray(entry?.baseChanges?.nodes) || entry.baseChanges.nodes.length > 0;
}

export async function hasCleanBaseHistory({ github, repo, prNumber, headRef, baseRef, core }) {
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
  const { pull, sameBranch } = await queryBaseHistory(github, repo, prNumber, headRef);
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
  return { ok: true, headRef: resolvedHeadRef, tip: SHA_RE.test(tip) ? tip : "" };
}

function readReviewCallerAt(git, commit) {
  ensureCommit(git, commit);
  const caller = git("show", `${commit}:${REVIEW_CALLER_PATH}`);
  return caller.status === 0 ? caller.stdout : null;
}

function hasNoRemoteBaseTag(git, baseRef) {
  if (git("show-ref", "--verify", "--quiet", `refs/tags/${baseRef}`).status === 0) {
    return false;
  }
  const remote = git("ls-remote", "--exit-code", "origin", `refs/tags/${baseRef}`);
  return remote.status === 2;
}

function isTrustedBaseBranchRun({
  cwd,
  gitEnv,
  git,
  run,
  mergeBase,
  baseSha,
  baseRef,
  workflowsRepository,
}) {
  if (!baseRef || !SHA_RE.test(String(run.head_sha || ""))) return false;
  if (!hasNoRemoteBaseTag(git, baseRef)) return false;
  ensureCommit(git, baseSha);
  if (!ensureCommitAndCheckAncestor(cwd, gitEnv, run.head_sha, baseSha)) return false;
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
