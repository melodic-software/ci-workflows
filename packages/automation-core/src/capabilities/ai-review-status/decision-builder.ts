import { boundDescription, normalizeSha40 } from "./stage-checks.ts";
import type {
  AiReviewStatusDecision,
  AiReviewStatusReasonCode,
  CommitStatusState,
  CommitStatusTarget,
  EvaluateAiReviewStatusInput,
  ResolvedAiReviewStatusConfig,
} from "./types.ts";

export interface DecisionBuildParams {
  readonly action: "publish" | "skip";
  readonly state: CommitStatusState | null;
  readonly reasonCode: AiReviewStatusReasonCode;
  readonly description: string;
  readonly targets: readonly CommitStatusTarget[];
  readonly config: ResolvedAiReviewStatusConfig;
  readonly requiresFreshReview?: boolean | undefined;
  readonly idempotentRetry: boolean;
  readonly auditNotes: readonly string[];
}

export function buildDecision(params: DecisionBuildParams): AiReviewStatusDecision {
  return Object.freeze({
    action: params.action,
    state: params.state,
    reasonCode: params.reasonCode,
    context: params.config.context,
    description: boundDescription(params.description, params.config.maxDescriptionLength),
    targets: Object.freeze([...params.targets]),
    ...(params.config.targetUrl === undefined ? {} : { targetUrl: params.config.targetUrl }),
    requiresFreshReview: params.requiresFreshReview ?? false,
    idempotentRetry: params.idempotentRetry,
    auditNotes: Object.freeze([...params.auditNotes]),
  });
}

export function resolveTargets(
  input: EvaluateAiReviewStatusInput,
  normalizedHeadSha: string,
): { readonly targets: readonly CommitStatusTarget[]; readonly mismatch: boolean } {
  if (!input.mergeGroup) {
    if (normalizedHeadSha === "") return { targets: [], mismatch: false };
    return {
      targets: [{ sha: normalizedHeadSha, kind: "pull-request" }],
      mismatch: false,
    };
  }
  const mgHead = normalizeSha40(input.mergeGroup.headSha);
  const mgVerifiedPrHead = normalizeSha40(input.mergeGroup.verifiedPrHeadSha);
  if (mgHead === "") {
    return { targets: [], mismatch: false };
  }
  const mismatch =
    mgVerifiedPrHead === "" || (normalizedHeadSha !== "" && mgVerifiedPrHead !== normalizedHeadSha);
  return {
    targets: [{ sha: mgHead, kind: "merge-group" }],
    mismatch,
  };
}
