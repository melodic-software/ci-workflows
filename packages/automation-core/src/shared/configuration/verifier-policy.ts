import {
  CAPABILITY_TIER_RANK,
  DEFAULT_CAPABILITY_TIER,
  resolveCatalogModel,
} from "./catalog.ts";
import type { CapabilityTier, StageExecutionConfig } from "./types.ts";

const VERIFIER_STAGE_IDS = new Set([
  "code-review",
  "security-review",
  "spec-verify",
  "specVerify",
]);

export interface VerifierPromotion {
  readonly stageId: string;
  readonly previousTier: CapabilityTier;
  readonly promotedTier: CapabilityTier;
  readonly reason: string;
}

export interface VerifierPolicyViolation {
  readonly stageId: string;
  readonly code: string;
  readonly message: string;
}

export interface VerifierPolicyOptions {
  readonly minimumTier?: CapabilityTier;
  readonly requireDistinctVerifierProvider?: boolean;
  readonly implementerModelId?: string;
}

export interface VerifierRoutingResult {
  readonly stages: Readonly<Record<string, StageExecutionConfig>>;
  readonly promotions: readonly VerifierPromotion[];
  readonly violations: readonly VerifierPolicyViolation[];
}

function checkDistinctProvider(
  stageId: string,
  stage: StageExecutionConfig,
  implementerModelId: string | undefined,
  requireDistinct: boolean,
): VerifierPolicyViolation | undefined {
  if (
    !requireDistinct ||
    implementerModelId === undefined ||
    stage.model === undefined
  ) {
    return undefined;
  }
  const implementerEntry = resolveCatalogModel({ modelId: implementerModelId });
  const verifierEntry = resolveCatalogModel({ modelId: stage.model });
  if (
    implementerEntry !== undefined &&
    verifierEntry !== undefined &&
    implementerEntry.provider === verifierEntry.provider
  ) {
    return {
      stageId,
      code: "same-provider-verifier",
      message: `Verifier stage "${stageId}" uses provider "${verifierEntry.provider}" matching implementer model "${implementerEntry.id}"`,
    };
  }
  return undefined;
}

/**
 * Enforce verifier tier floors and independent-verifier checks purely
 * without side-effecting callbacks, returning updated stages, promotions, and violations.
 */
export function applyVerifierRoutingPolicy(
  stages: Readonly<Record<string, StageExecutionConfig>>,
  options: VerifierPolicyOptions = {},
): VerifierRoutingResult {
  const minimumTier = options.minimumTier ?? DEFAULT_CAPABILITY_TIER;
  const requireDistinct = options.requireDistinctVerifierProvider ?? true;
  const updatedStages: Record<string, StageExecutionConfig> = { ...stages };
  const promotions: VerifierPromotion[] = [];
  const violations: VerifierPolicyViolation[] = [];
  const minRank = CAPABILITY_TIER_RANK[minimumTier];

  for (const [stageId, stage] of Object.entries(stages)) {
    if (!VERIFIER_STAGE_IDS.has(stageId)) {
      continue;
    }
    const currentTier =
      stage.profile?.capabilityTier ?? DEFAULT_CAPABILITY_TIER;
    if (CAPABILITY_TIER_RANK[currentTier] < minRank) {
      updatedStages[stageId] = {
        ...stage,
        profile: {
          ...stage.profile,
          capabilityTier: minimumTier,
        },
      };
      promotions.push({
        stageId,
        previousTier: currentTier,
        promotedTier: minimumTier,
        reason: `Promoted verifier stage "${stageId}" to minimum tier "${minimumTier}"`,
      });
    }
    const providerViolation = checkDistinctProvider(
      stageId,
      updatedStages[stageId] ?? stage,
      options.implementerModelId,
      requireDistinct,
    );
    if (providerViolation !== undefined) {
      violations.push(providerViolation);
    }
  }

  return {
    stages: updatedStages,
    promotions,
    violations,
  };
}
