import { type LimitRefusal, limitRefusal } from "#shared/kernel/index.ts";

import { hasNonQuotaLegFailure, resolveStageDegradation } from "./degradation.ts";
import { assertSoundSpecVerifyArtifact } from "./soundness-guards.ts";
import type { DegradationContextInput, SpecArtifactPayload } from "./verdict-types.ts";

function reduceCompletedSpecArtifact(
  headSha: string,
  specArtifactData: SpecArtifactPayload,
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
        error instanceof Error ? error.message : "spec-verify failed its soundness check",
      );
      return { specStatus: "fail", specProvenance: "", verifyHold: true };
    }
  }
  if (specArtifactData.verdict === "fail" || criteria.some((c) => c.status === "fail")) {
    failureReasons.push("spec-verify failed criteria check");
    return { specStatus: "fail", specProvenance: "", verifyHold: true };
  }
  return { specStatus: "hold", specProvenance: "", verifyHold: true };
}

export function reduceSpecVerifyStage(params: {
  readonly headSha: string;
  readonly specSkip: boolean;
  readonly runSpecVerify: boolean;
  readonly specResult: string;
  readonly specArtifactData: SpecArtifactPayload | null;
  readonly isSameRepo: boolean;
  readonly degradation?: DegradationContextInput | undefined;
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
}): {
  readonly specStatus: string;
  readonly specProvenance: string;
  readonly verifyHold: boolean;
  readonly refusal?: LimitRefusal | undefined;
} {
  if (params.specSkip && !params.runSpecVerify) {
    return { specStatus: "skip", specProvenance: "", verifyHold: false };
  }
  if (params.specResult === "success" && params.specArtifactData?.head_sha === params.headSha) {
    return reduceCompletedSpecArtifact(
      params.headSha,
      params.specArtifactData,
      params.failureReasons,
    );
  }
  const refusal = limitRefusal(params.degradation?.specLegOutcomes);
  const isUnfinishedPass =
    refusal !== undefined &&
    params.specArtifactData !== null &&
    reduceCompletedSpecArtifact(params.headSha, params.specArtifactData, []).specStatus === "pass";
  if (params.specArtifactData === null || isUnfinishedPass) {
    const specTier3 = resolveStageDegradation({
      lane: "spec-verify",
      isSameRepo: params.isSameRepo,
      automationDisabled: Boolean(params.degradation?.automationDisabled),
      stageReviewDisabled: false,
      providerDisabled: Boolean(params.degradation?.specProviderDisabled),
      refusal,
      codexHasUnresolvedFindings: false,
      hasNonMissingFailure: hasNonQuotaLegFailure(params.degradation?.specLegOutcomes),
    });
    const { verdict: specStatus, provenance: specProvenance, reason } = specTier3;
    if (specStatus) {
      params.degradedReasons.push(reason);
      return { specStatus, specProvenance, verifyHold: false, refusal };
    }
  }
  return { specStatus: "hold", specProvenance: "", verifyHold: true };
}
