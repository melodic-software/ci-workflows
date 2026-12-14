/**
 * Pure `spec-verify` stage reducer with Draft 2020-12 criteria soundness checks and
 * optional Tier-3 degradation for same-repo PRs. Zero Node builtins, zero I/O.
 */

import {
  hasNonQuotaLegFailure,
  isQuotaOnlyLegFailure,
  resolveStageDegradation,
} from "./degradation.ts";
import { assertSoundSpecVerifyArtifact } from "./soundness-guards.ts";
import type {
  DegradationContextInput,
  SpecArtifactData,
} from "./verdict-types.ts";

function reduceCompletedSpecArtifact(
  headSha: string,
  specArtifactData: SpecArtifactData,
  failureReasons: string[],
) {
  const criteria = Array.isArray(specArtifactData.criteria_checked)
    ? specArtifactData.criteria_checked
    : [];
  if (specArtifactData.verdict === "pass") {
    try {
      assertSoundSpecVerifyArtifact(specArtifactData, headSha);
      return { specStatus: "pass", specProvenance: "", verifyHold: false };
    } catch (error) {
      failureReasons.push(
        error instanceof Error
          ? error.message
          : "spec-verify failed Draft 2020-12 soundness check",
      );
      return { specStatus: "fail", specProvenance: "", verifyHold: true };
    }
  }
  if (
    specArtifactData.verdict === "fail" ||
    criteria.some((c) => c.status === "fail")
  ) {
    failureReasons.push("spec-verify failed criteria check");
    return { specStatus: "fail", specProvenance: "", verifyHold: true };
  }
  return { specStatus: "hold", specProvenance: "", verifyHold: true };
}

/**
 * Reduce `spec-verify` outcome with Draft 2020-12 criteria soundness checks and
 * optional Tier-3 degradation for same-repo PRs.
 */
export function reduceSpecVerifyStage(params: {
  readonly headSha: string;
  readonly specSkip: boolean;
  readonly runSpecVerify: boolean;
  readonly specResult: string;
  readonly specArtifactData: SpecArtifactData | null;
  readonly isSameRepo: boolean;
  readonly degradation?: DegradationContextInput | undefined;
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
}): {
  readonly specStatus: string;
  readonly specProvenance: string;
  readonly verifyHold: boolean;
} {
  if (params.specSkip && !params.runSpecVerify) {
    return { specStatus: "skip", specProvenance: "", verifyHold: false };
  }
  if (
    params.specResult === "success" &&
    params.specArtifactData?.head_sha === params.headSha
  ) {
    return reduceCompletedSpecArtifact(
      params.headSha,
      params.specArtifactData,
      params.failureReasons,
    );
  }
  if (params.specArtifactData === null) {
    const specTier3 = resolveStageDegradation({
      lane: "spec-verify",
      isSameRepo: params.isSameRepo,
      automationDisabled: Boolean(params.degradation?.automationDisabled),
      stageReviewDisabled: false,
      providerDisabled: Boolean(params.degradation?.specProviderDisabled),
      quotaExhausted: isQuotaOnlyLegFailure(
        params.degradation?.specLegOutcomes,
      ),
      codexHasUnresolvedFindings: false,
      hasNonMissingFailure: hasNonQuotaLegFailure(
        params.degradation?.specLegOutcomes,
      ),
    });
    if (specTier3.degraded) {
      if (specTier3.reason) params.degradedReasons.push(specTier3.reason);
      return {
        specStatus: "skip",
        specProvenance: specTier3.provenance,
        verifyHold: false,
      };
    }
  }
  return { specStatus: "hold", specProvenance: "", verifyHold: true };
}
