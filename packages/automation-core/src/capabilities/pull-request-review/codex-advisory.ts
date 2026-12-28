import { SHA_PATTERN } from "#shared/kernel/index.ts";

import {
  extractCodexAdvisoryStates,
  hasTrustedCleanCodexSecurityReceipt,
} from "./codex-comment-parser.ts";
import type {
  CodexAdvisory,
  ReducedPipelineVerdicts,
  ReducePrPipelineVerdictsParams,
} from "./verdict-types.ts";

type ReviewStages = Pick<
  ReducedPipelineVerdicts,
  "codeVerdict" | "codeProvenance" | "securityVerdict" | "securityProvenance"
>;

function isExplicitlyFalse(value: unknown): boolean {
  return typeof value === "boolean" && !value;
}

function resolveLaneAdvisoryStatus(
  lane: "code-review" | "security-review",
  states: ReturnType<typeof extractCodexAdvisoryStates>,
  headSha: string,
  cleanSecurityReceipt: boolean,
): "clean" | "unresolved" | undefined {
  const security = lane === "security-review";
  const reviews = states.flatMap(({ isSummary, state, outdated }) => {
    const review = security ? state.security_review : state.code_review;
    if (review?.commit_sha !== headSha || outdated?.includes(lane)) return [];
    return [{ isSummary, review }];
  });
  const summary = reviews.find(({ isSummary }) => isSummary)?.review;
  if (!summary) return undefined;

  const latest = reviews.find(
    ({ isSummary, review }) =>
      isSummary || review.status !== "completed" || review.has_unresolved_findings,
  )?.review;
  if (latest?.status !== "completed") return undefined;
  const openSummary = reviews.some(
    ({ isSummary, review }) =>
      isSummary && review.status === "completed" && review.has_unresolved_findings,
  );
  if (latest.has_unresolved_findings || openSummary) return "unresolved";
  return isExplicitlyFalse(summary.has_unresolved_findings) || (security && cleanSecurityReceipt)
    ? "clean"
    : undefined;
}

export function summarizeCodexAdvisory(
  params: ReducePrPipelineVerdictsParams,
  stages: ReviewStages,
  securityReviewInfraFailed: boolean,
): CodexAdvisory | undefined {
  const { degradation, codexFallback } = params;
  const codeReviewed =
    params.runCodeReview &&
    !stages.codeProvenance &&
    stages.codeVerdict !== "fail" &&
    stages.codeVerdict !== "skip";
  const securityReviewed =
    params.runSecurityReview &&
    !stages.securityProvenance &&
    !securityReviewInfraFailed &&
    stages.securityVerdict !== "hold" &&
    stages.securityVerdict !== "skip";
  const receipt = codexFallback?.comments?.length ? codexFallback : params.codexAdvisoryReceipt;
  const headSha = params.headSha.trim().toLowerCase();
  const isDisabled =
    isExplicitlyFalse(params.codexAdvisoryEnabled) ||
    Boolean(degradation?.codexProviderDisabled) ||
    Boolean(degradation?.automationDisabled);
  if (
    (!codeReviewed && !securityReviewed) ||
    isDisabled ||
    !receipt?.comments?.length ||
    !SHA_PATTERN.test(headSha)
  ) {
    return undefined;
  }

  const source = { ...receipt, comments: receipt.comments, headSha };
  const states = extractCodexAdvisoryStates(source);
  const cleanSecurityReceipt = securityReviewed && hasTrustedCleanCodexSecurityReceipt(source);
  const code = codeReviewed
    ? resolveLaneAdvisoryStatus("code-review", states, headSha, cleanSecurityReceipt)
    : undefined;
  const security = securityReviewed
    ? resolveLaneAdvisoryStatus("security-review", states, headSha, cleanSecurityReceipt)
    : undefined;
  return code || security
    ? Object.freeze({ ...(code && { code }), ...(security && { security }) })
    : undefined;
}
