import process from "node:process";

import { MERGE_HOLD_LABELS } from "#automation-core/types";

const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;
const SHA_RE = /^[0-9a-f]{40}$/u;
const REVIEW_TITLE_SHA_RE = /^(?:PR|Dependabot) review ([0-9a-f]{40})$/u;
const REVIEW_TITLE_PR_RE = /^(?:PR|Dependabot) review ([1-9][0-9]*)$/u;
const REVIEW_WORKFLOW_PATH = ".github/workflows/on-pull-request-review.yml";

const HOLD_LABELS = new Set([
  ...MERGE_HOLD_LABELS.map((label) => label.toLowerCase()),
  "do-not-unblock",
  "no-auto-unblock",
]);

function hasHoldLabel(pr) {
  if (!Array.isArray(pr?.labels)) return false;
  return pr.labels.some((label) => {
    const name = typeof label === "string" ? label : label?.name;
    return typeof name === "string" && HOLD_LABELS.has(name.trim().toLowerCase());
  });
}

function isEligibleUnblockPullRequest(pr, { fullName, defaultBranch }) {
  return (
    pr?.state === "open" &&
    pr?.head?.repo?.full_name === fullName &&
    !pr?.draft &&
    !hasHoldLabel(pr) &&
    (!defaultBranch || pr?.base?.ref === defaultBranch)
  );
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
  if (workflowPath !== REVIEW_WORKFLOW_PATH) return null;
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

function emitResolvedPr(core, { prNumber, headSha, source }) {
  core.setOutput("pr-number", prNumber);
  core.setOutput("head-sha", headSha);
  return { prNumber, headSha, source };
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
    return { prNumber: "", headSha: "", source: "none" };
  }
  try {
    const { data: pr } = await github.rest.pulls.get({
      owner,
      repo,
      pull_number: candidateNumber,
    });
    const headMatches =
      !requireHeadMatch ||
      (pr?.head?.ref === expectedHeadBranch && pr?.head?.sha === expectedHeadSha);
    if (isEligibleUnblockPullRequest(pr, eligibility) && headMatches) {
      return {
        prNumber: String(pr.number),
        headSha: String(pr.head?.sha || ""),
        source: "display-title-pr",
      };
    }
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  return { prNumber: "", headSha: "", source: "none" };
}

async function resolvePrByHeadSha({
  github,
  owner,
  repo,
  targetSha,
  headBranch,
  source,
  eligibility,
}) {
  if (!SHA_RE.test(targetSha)) {
    return { prNumber: "", headSha: "", source: "none" };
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
  const match = pulls.find(
    (pr) => pr?.head?.sha === targetSha && isEligibleUnblockPullRequest(pr, eligibility),
  );
  return match
    ? { prNumber: String(match.number), headSha: targetSha, source }
    : { prNumber: "", headSha: "", source: "none" };
}

function readWorkflowRunMeta(context, env) {
  const workflowRun = context?.payload?.workflow_run;
  return {
    workflowRun,
    conclusion: String(env.WORKFLOW_RUN_CONCLUSION || workflowRun?.conclusion || "").trim(),
    repoId: String(env.REPO_ID ?? context?.payload?.repository?.id ?? "").trim(),
    defaultBranch: String(
      env.DEFAULT_BRANCH || context?.payload?.repository?.default_branch || "",
    ).trim(),
    headBranch: String(env.WORKFLOW_RUN_HEAD_BRANCH || workflowRun?.head_branch || "").trim(),
    displayTitle: String(env.WORKFLOW_RUN_DISPLAY_TITLE || workflowRun?.display_title || "").trim(),
    workflowPath: String(env.WORKFLOW_RUN_PATH || workflowRun?.path || "").trim(),
    workflowEvent: String(env.WORKFLOW_RUN_EVENT || workflowRun?.event || "").trim(),
  };
}

export async function resolveUnblockPrNumber({ github, context, core, env = process.env }) {
  const explicit = String(env.INPUT_PR_NUMBER || "").trim();
  const rawFailedHeadSha = String(env.FAILED_HEAD_SHA || "").trim();
  if (POSITIVE_INT_RE.test(explicit)) {
    return emitResolvedPr(core, {
      prNumber: explicit,
      headSha: rawFailedHeadSha,
      source: "input",
    });
  }
  const meta = readWorkflowRunMeta(context, env);
  const { owner, repo } = context.repo;
  const fullName = `${owner}/${repo}`;
  if (
    meta.conclusion !== "failure" ||
    !isSameRepoWorkflowRun({ workflowRun: meta.workflowRun, env, fullName, repoId: meta.repoId })
  ) {
    return emitResolvedPr(core, { prNumber: "", headSha: "", source: "none" });
  }
  const eligibility = { fullName, defaultBranch: meta.defaultBranch };
  const titleTarget = resolveTitleTarget(meta);
  if (titleTarget?.kind === "pr") {
    const resolved = await resolvePrByTitleNumber({
      github,
      owner,
      repo,
      candidateNumber: titleTarget.prNumber,
      eligibility,
      requireHeadMatch: titleTarget.requireHeadMatch,
      expectedHeadBranch: meta.headBranch,
      expectedHeadSha: rawFailedHeadSha,
    });
    return emitResolvedPr(core, resolved);
  }
  const isTitleSha = titleTarget?.kind === "sha";
  const resolved = await resolvePrByHeadSha({
    github,
    owner,
    repo,
    targetSha: isTitleSha ? titleTarget.sha : rawFailedHeadSha,
    headBranch: isTitleSha ? "" : meta.headBranch,
    source: isTitleSha ? "display-title-sha" : "failed-head-sha",
    eligibility,
  });
  return emitResolvedPr(core, resolved);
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
