import { SHA_PATTERN } from "#shared/kernel/index.ts";

import {
  type CodexStateExtractionResult,
  extractCodexReviewStates,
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
  summaries: readonly CodexStateExtractionResult[],
  headSha: string,
  cleanSecurityReceipt: boolean,
): "clean" | "unresolved" | undefined {
  const security = lane === "security-review";
  let clean = false;
  for (const { state, outdated } of summaries) {
    const review = security ? state?.security_review : state?.code_review;
    const isCurrentCompleted =
      review?.commit_sha === headSha && review.status === "completed" && !outdated?.includes(lane);
    if (!isCurrentCompleted) continue;
    if (review.has_unresolved_findings) return "unresolved";
    if (isExplicitlyFalse(review.has_unresolved_findings) || (security && cleanSecurityReceipt)) {
      clean = true;
    }
  }
  return clean ? "clean" : undefined;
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
  const summaries = extractCodexReviewStates({ ...source, summariesOnly: true });
  const cleanSecurityReceipt = securityReviewed && hasTrustedCleanCodexSecurityReceipt(source);
  const code = codeReviewed
    ? resolveLaneAdvisoryStatus("code-review", summaries, headSha, cleanSecurityReceipt)
    : undefined;
  const security = securityReviewed
    ? resolveLaneAdvisoryStatus("security-review", summaries, headSha, cleanSecurityReceipt)
    : undefined;
  return code || security
    ? Object.freeze({ ...(code && { code }), ...(security && { security }) })
    : undefined;
}
