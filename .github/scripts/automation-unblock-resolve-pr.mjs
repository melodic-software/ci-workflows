import process from "node:process";

import { REVIEW_CALLER_PATH } from "#automation-core/code-hosting";
import { findBlockingPrLabel } from "#automation-core/work-tracking";

import { parseMergeGroupRef } from "../actions/_review-verdict/merge-queue.mjs";
import { findReviewDoubt } from "./automation-unblock-reviewed-head.mjs";
import {
  findReviewRefusal,
  parseSubmittedReviewTitle,
} from "./automation-unblock-submitted-review.mjs";

const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;
const SHA_RE = /^[0-9a-f]{40}$/u;
const REVIEW_TITLE_SHA_RE = /^(?:PR|Dependabot) review ([0-9a-f]{40})$/u;
const REVIEW_TITLE_PR_RE = /^(?:PR|Dependabot) review ([1-9][0-9]*)$/u;

const UNRESOLVED = Object.freeze({ prNumber: "", headSha: "", source: "none" });

function isUnblockTarget(pr, { fullName, defaultBranch }) {
  return (
    pr?.state === "open" &&
    pr?.head?.repo?.full_name === fullName &&
    !pr?.draft &&
    (!defaultBranch || pr?.base?.ref === defaultBranch)
  );
}

function resolveUnlessHeld(pr, resolved) {
  const policy = findBlockingPrLabel(pr.labels, "unblock");
  return policy
    ? { ...UNRESOLVED, reason: policy.stopReason, skippedPrNumber: pr.number }
    : resolved;
}

function isSameRepoWorkflowRun({ workflowRun, env, fullName, repoId }) {
  const headRepoFullName = String(
    env.WORKFLOW_RUN_HEAD_REPO_FULL_NAME || workflowRun?.head_repository?.full_name || "",
  ).trim();
  const headRepoId = String(
    env.WORKFLOW_RUN_HEAD_REPO_ID ?? workflowRun?.head_repository?.id ?? "",
  ).trim();
  return (
    Boolean(fullName) && Boolean(repoId) && headRepoFullName === fullName && headRepoId === repoId
  );
}

function resolveTitleTarget({
  displayTitle,
  workflowPath,
  workflowEvent,
  headBranch,
  defaultBranch,
}) {
  if (workflowPath !== REVIEW_CALLER_PATH) return null;
  const titlePrMatch = REVIEW_TITLE_PR_RE.exec(displayTitle);
  if (titlePrMatch) {
    if (
      workflowEvent === "pull_request" ||
      (workflowEvent === "workflow_dispatch" && defaultBranch && headBranch === defaultBranch)
    ) {
      return {
        kind: "pr",
        prNumber: Number.parseInt(titlePrMatch[1], 10),
        requireHeadMatch: workflowEvent === "pull_request",
      };
    }
    return null;
  }
  const titleShaMatch = REVIEW_TITLE_SHA_RE.exec(displayTitle);
  if (
    titleShaMatch &&
    workflowEvent === "workflow_run" &&
    defaultBranch &&
    headBranch === defaultBranch
  ) {
    return { kind: "sha", sha: titleShaMatch[1] };
  }
  return null;
}

async function listOpenPulls(github, params) {
  if (typeof github.paginate === "function") {
    return (await github.paginate(github.rest.pulls.list, params)) || [];
  }
  const all = [];
  for (let page = 1; ; page += 1) {
    const batch = (await github.rest.pulls.list({ ...params, page })).data || [];
    all.push(...batch);
    if (batch.length < (params.per_page || 100)) break;
  }
  return all;
}

function emitResolvedPr(core, { skippedPrNumber, ...resolved }) {
  core.setOutput("pr-number", resolved.prNumber);
  core.setOutput("head-sha", resolved.headSha);
  core.setOutput("merge-group-base-sha", resolved.mergeGroupBaseSha ?? "");
  core.setOutput("submitted-review-id", resolved.submittedReviewId ?? "");
  if (resolved.reason) {
    core.notice(`Unblock skipped pull request #${skippedPrNumber} (${resolved.reason}).`);
  }
  return resolved;
}

async function findPrByNumber({ github, owner, repo, number }) {
  try {
    return (await github.rest.pulls.get({ owner, repo, pull_number: number })).data;
  } catch (error) {
    if (error?.status !== 404) throw error;
    return null;
  }
}

async function resolvePrByTitleNumber({
  github,
  owner,
  repo,
  candidateNumber,
  eligibility,
  requireHeadMatch,
  expectedHeadBranch,
  expectedHeadSha,
}) {
  if (requireHeadMatch && (!expectedHeadBranch || !SHA_RE.test(expectedHeadSha))) {
    return UNRESOLVED;
  }
  const pr = await findPrByNumber({ github, owner, repo, number: candidateNumber });
  const headMatches =
    !requireHeadMatch ||
    (pr?.head?.ref === expectedHeadBranch && pr?.head?.sha === expectedHeadSha);
  if (!isUnblockTarget(pr, eligibility) || !headMatches) return UNRESOLVED;
  return resolveUnlessHeld(pr, {
    prNumber: String(pr.number),
    headSha: String(pr.head?.sha || ""),
    source: "display-title-pr",
  });
}

async function readNewestBaseCommitInTestMerge({
  github,
  core,
  owner,
  repo,
  baseBranch,
  testMergeSha,
}) {
  if (!SHA_RE.test(testMergeSha)) return "";
  try {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${baseBranch}...${testMergeSha}`,
      per_page: 1,
    });
    return String(data?.merge_base_commit?.sha || "");
  } catch (error) {
    core.info(`Base commit of the test merge ${testMergeSha} is unknown: ${error?.message}`);
    return "";
  }
}

async function hadRunsBefore({ github, owner, repo, headSha, time }) {
  const { data } = await github.rest.actions.listWorkflowRunsForRepo({
    owner,
    repo,
    head_sha: headSha,
    created: `<${time}`,
    per_page: 1,
  });
  return data.total_count > 0;
}

async function resolveQueuedPr({
  github,
  core,
  owner,
  repo,
  headBranch,
  queueRunCreatedAt,
  testMergeSha,
  eligibility,
}) {
  const queued = parseMergeGroupRef(headBranch);
  if (!queued) {
    core.warning(
      `Unblock cannot read a pull request number from the merge queue branch '${headBranch}'.`,
    );
    return UNRESOLVED;
  }
  const pr = await findPrByNumber({ github, owner, repo, number: queued.ownPr });
  if (!isUnblockTarget(pr, eligibility)) return UNRESOLVED;
  const resolved = resolveUnlessHeld(pr, {
    prNumber: String(pr.number),
    headSha: testMergeSha,
    source: "merge-queue-branch",
  });
  if (resolved.prNumber === "") return resolved;
  const isHeadInTestMerge = await hadRunsBefore({
    github,
    owner,
    repo,
    headSha: pr.head.sha,
    time: queueRunCreatedAt,
  });
  if (!isHeadInTestMerge) {
    return { ...UNRESOLVED, reason: "pushed-after-queue-run", skippedPrNumber: pr.number };
  }
  const mergeGroupBaseSha = await readNewestBaseCommitInTestMerge({
    github,
    core,
    owner,
    repo,
    baseBranch: queued.branch,
    testMergeSha,
  });
  return { ...resolved, mergeGroupBaseSha };
}

async function resolvePrByHeadSha({
  github,
  owner,
  repo,
  targetSha,
  headBranch,
  requireHeadBranch,
  source,
  eligibility,
}) {
  if (!SHA_RE.test(targetSha)) {
    return UNRESOLVED;
  }
  const useHeadFilter = Boolean(headBranch) && headBranch !== eligibility.defaultBranch;
  const baseParams = { owner, repo, state: "open", per_page: 100 };
  const initialParams = useHeadFilter
    ? { ...baseParams, head: `${owner}:${headBranch}` }
    : baseParams;
  let pulls = await listOpenPulls(github, initialParams);
  if (pulls.length === 0 && useHeadFilter) {
    pulls = await listOpenPulls(github, baseParams);
  }
  const outcomes = pulls
    .filter((pr) => pr?.head?.sha === targetSha && isUnblockTarget(pr, eligibility))
    .filter((pr) => !requireHeadBranch || pr.head.ref === headBranch)
    .map((pr) =>
      resolveUnlessHeld(pr, { prNumber: String(pr.number), headSha: targetSha, source }),
    );
  return outcomes.find(({ prNumber }) => prNumber !== "") ?? outcomes[0] ?? UNRESOLVED;
}

async function resolveUnlessRefused(resolved, findRefusal) {
  if (resolved.prNumber === "") return resolved;
  const reason = await findRefusal(resolved.headSha);
  return reason ? { ...UNRESOLVED, reason, skippedPrNumber: resolved.prNumber } : resolved;
}

async function resolveSubmittedReview({ meta, ...source }) {
  const submitted = parseSubmittedReviewTitle(meta.displayTitle);
  if (!submitted) return UNRESOLVED;
  const pr = await resolvePrByTitleNumber({ ...source, candidateNumber: submitted.prNumber });
  const resolved = await resolveUnlessRefused(pr, (headSha) =>
    findReviewRefusal({ ...source, ...submitted, headSha }),
  );
  return resolved.prNumber === ""
    ? resolved
    : { ...resolved, submittedReviewId: submitted.reviewId };
}

function readWorkflowRunMeta(context, env) {
  const workflowRun = context?.payload?.workflow_run;
  return {
    workflowRun,
    runId: String(env.WORKFLOW_RUN_ID || workflowRun?.id || "").trim(),
    conclusion: String(env.WORKFLOW_RUN_CONCLUSION || workflowRun?.conclusion || "").trim(),
    repoId: String(env.REPO_ID ?? context?.payload?.repository?.id ?? "").trim(),
    defaultBranch: String(
      env.DEFAULT_BRANCH || context?.payload?.repository?.default_branch || "",
    ).trim(),
    headBranch: String(env.WORKFLOW_RUN_HEAD_BRANCH || workflowRun?.head_branch || "").trim(),
    displayTitle: String(env.WORKFLOW_RUN_DISPLAY_TITLE || workflowRun?.display_title || "").trim(),
    workflowPath: String(env.WORKFLOW_RUN_PATH || workflowRun?.path || "").trim(),
    workflowEvent: String(env.WORKFLOW_RUN_EVENT || workflowRun?.event || "").trim(),
    createdAt: String(env.WORKFLOW_RUN_CREATED_AT || workflowRun?.created_at || "").trim(),
  };
}

async function resolveFailedRunPr({ meta, failedHeadSha, ...source }) {
  const titleTarget = resolveTitleTarget(meta);
  if (titleTarget?.kind === "pr") {
    return resolvePrByTitleNumber({
      ...source,
      candidateNumber: titleTarget.prNumber,
      requireHeadMatch: titleTarget.requireHeadMatch,
      expectedHeadBranch: meta.headBranch,
      expectedHeadSha: failedHeadSha,
    });
  }
  if (meta.workflowEvent === "workflow_dispatch") return UNRESOLVED;
  const isTitleSha = titleTarget?.kind === "sha";
  return resolvePrByHeadSha({
    ...source,
    targetSha: isTitleSha ? titleTarget.sha : failedHeadSha,
    headBranch: isTitleSha ? "" : meta.headBranch,
    requireHeadBranch: meta.workflowEvent === "pull_request",
    source: isTitleSha ? "display-title-sha" : "failed-head-sha",
  });
}

export async function resolveUnblockPrNumber({ github, context, core, env = process.env }) {
  const explicit = String(env.INPUT_PR_NUMBER || "").trim();
  const rawFailedHeadSha = String(env.FAILED_HEAD_SHA || "").trim();
  const meta = readWorkflowRunMeta(context, env);
  const isReviewSubmitted = meta.workflowEvent === "pull_request_review";
  if (!isReviewSubmitted && POSITIVE_INT_RE.test(explicit)) {
    return emitResolvedPr(core, { prNumber: explicit, headSha: rawFailedHeadSha, source: "input" });
  }
  const { owner, repo } = context.repo;
  const fullName = `${owner}/${repo}`;
  if (
    (meta.conclusion !== "failure" && !isReviewSubmitted) ||
    !isSameRepoWorkflowRun({ workflowRun: meta.workflowRun, env, fullName, repoId: meta.repoId })
  ) {
    return emitResolvedPr(core, UNRESOLVED);
  }
  const eligibility = { fullName, defaultBranch: meta.defaultBranch };
  const source = { github, core, owner, repo, eligibility };
  if (isReviewSubmitted) {
    return emitResolvedPr(core, await resolveSubmittedReview({ ...source, meta }));
  }
  if (meta.workflowEvent === "merge_group") {
    const resolved = await resolveQueuedPr({
      ...source,
      headBranch: meta.headBranch,
      queueRunCreatedAt: meta.createdAt,
      testMergeSha: rawFailedHeadSha,
    });
    return emitResolvedPr(core, resolved);
  }
  const resolved = await resolveFailedRunPr({ ...source, meta, failedHeadSha: rawFailedHeadSha });
  const isReviewOnRequest =
    meta.workflowPath === REVIEW_CALLER_PATH && meta.workflowEvent !== "workflow_run";
  return emitResolvedPr(
    core,
    isReviewOnRequest
      ? await resolveUnlessRefused(resolved, (headSha) =>
          findReviewDoubt({ ...source, runId: meta.runId, headSha }),
        )
      : resolved,
  );
}

export const ALLOWED_PRIVATE_BUDGET_TIERS = new Set(["", "tier-0-ghec"]);

export function evaluateUnblockGate({
  prNumber,
  eventName,
  verifyProceed,
  repoVisibility,
  budgetTier,
}) {
  const normalizedPr = String(prNumber ?? "").trim();
  const normalizedEvent = String(eventName ?? "").trim();
  const normalizedProceed = String(verifyProceed ?? "").trim();
  const normalizedVisibility = String(repoVisibility ?? "").trim();
  const normalizedTier = String(budgetTier ?? "").trim();

  if (!POSITIVE_INT_RE.test(normalizedPr)) {
    return { proceed: false, prNumber: "", reason: "invalid-pr-number" };
  }
  const triggerOk =
    normalizedEvent === "workflow_run" ||
    (normalizedEvent === "workflow_dispatch" && normalizedProceed === "true");
  if (!triggerOk) {
    return { proceed: false, prNumber: "", reason: "unauthorized-trigger" };
  }
  if (
    normalizedEvent === "workflow_run" &&
    normalizedVisibility !== "public" &&
    !ALLOWED_PRIVATE_BUDGET_TIERS.has(normalizedTier)
  ) {
    return { proceed: false, prNumber: "", reason: "budget-tier-blocked" };
  }
  return { proceed: true, prNumber: normalizedPr, reason: "" };
}

export async function validateUnblockGate({ core, env = process.env }) {
  const decision = evaluateUnblockGate({
    prNumber: env.PR_NUMBER,
    eventName: env.EVENT_NAME,
    verifyProceed: env.VERIFY_PROCEED,
    repoVisibility: env.REPO_VISIBILITY,
    budgetTier: env.BUDGET_TIER,
  });
  core.setOutput("enabled", String(decision.proceed));
  core.setOutput("pr-number", decision.prNumber);
  if (!decision.proceed) {
    core.info(`Unblock gate skipped run (${decision.reason}).`);
  }
  return decision;
}
