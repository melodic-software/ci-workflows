import type {
  SemanticClassifierMode,
  SemanticClassifierVerdictRecord,
} from "#shared/kernel/index.ts";

import { needsOwnerView } from "./classifier-verdict.ts";

const SHA40_RE = /^[0-9a-f]{40}$/u;

export interface ScopeDeltaCarryForwardInput {
  readonly mode: SemanticClassifierMode;
  readonly allowScopeDeltaCarryForward: boolean;
  readonly priorApprovalSha: string;
  readonly currentHeadSha: string;
  readonly priorMergeBase: string;
  readonly currentMergeBase: string;
  readonly policySelfEdit: boolean;
  readonly classifierVerdict?: SemanticClassifierVerdictRecord | null | undefined;
}

export interface ScopeDeltaCarryForwardDecision {
  readonly canPreserveApproval: boolean;
  readonly wouldPreserveApproval: boolean;
  readonly originApprovalSha: string;
  readonly reason: string;
}

export function evaluateScopeDeltaCarryForward(
  input: ScopeDeltaCarryForwardInput,
): ScopeDeltaCarryForwardDecision {
  const priorSha = input.priorApprovalSha.trim().toLowerCase();
  const currentSha = input.currentHeadSha.trim().toLowerCase();
  const priorBase = input.priorMergeBase.trim().toLowerCase();
  const currentBase = input.currentMergeBase.trim().toLowerCase();

  const deny = (reason: string): ScopeDeltaCarryForwardDecision =>
    Object.freeze({
      canPreserveApproval: false,
      wouldPreserveApproval: false,
      originApprovalSha: "",
      reason,
    });

  if (!input.allowScopeDeltaCarryForward) {
    return deny("scope-delta carry-forward is disabled by configuration");
  }
  if (input.policySelfEdit) {
    return deny("policySelfEdit forbids approval carry-forward");
  }
  if (!SHA40_RE.test(priorSha) || !SHA40_RE.test(currentSha)) {
    return deny("priorApprovalSha and currentHeadSha must be valid 40-hex SHAs");
  }
  if (!SHA40_RE.test(priorBase) || priorBase !== currentBase) {
    return deny("merge-base changed since prior approval; fresh review required");
  }
  const verdict = input.classifierVerdict;
  if (!verdict) {
    return deny("missing SHA-bound semantic classifier verdict");
  }
  if (verdict.head_sha.trim().toLowerCase() !== currentSha) {
    return deny("semantic classifier verdict head_sha does not match currentHeadSha");
  }
  if (verdict.scopeDeltaChanged) {
    return deny(
      `follow-up commit changed PR scope/intent (axis=${verdict.axis}): ${verdict.rationale}`,
    );
  }
  if (verdict.humanReviewRequired || verdict.axis !== "none") {
    return deny(`semantic classifier requires human review (axis=${verdict.axis})`);
  }
  if (needsOwnerView(verdict.visibleChange)) {
    return deny("semantic classifier found a visible change that the owner has not approved");
  }

  const canPreserveApproval = input.mode === "enforcing";
  const reason = canPreserveApproval
    ? `SHA-bound semantic classifier confirmed no intent/scope delta since ${priorSha.slice(0, 7)}`
    : `advisory calibration: would preserve approval from ${priorSha.slice(0, 7)} once mode=enforcing`;

  return Object.freeze({
    canPreserveApproval,
    wouldPreserveApproval: true,
    originApprovalSha: priorSha,
    reason,
  });
}
