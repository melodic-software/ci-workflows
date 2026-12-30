import fs from "node:fs";

import { isPlainObject } from "#automation-core/types";

import {
  assertSpilloverOnlyPatches,
  findOverflowTier,
  findTierById,
  getPauseTier,
  getPrimaryTier,
} from "./policy.ts";
import {
  type CappedOverflowTier,
  type FailoverDecision,
  type FailoverPolicy,
  type OverflowBillingSnapshot,
  REPOSITORY_ROUTING_STRATEGIES,
  type RepositoryOverrideDecision,
  type RepositoryRoutingOverride,
  type RoleVariablePatch,
  type RunnerTier,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
  TIER_KINDS,
  TRANSITION_REASONS,
} from "./types.ts";

export interface RepositoryOverrideEvaluationInput {
  readonly policy: FailoverPolicy;
  readonly override: RepositoryRoutingOverride;
  readonly orgDecision: FailoverDecision;
  readonly orgStateReadable?: boolean | undefined;
  readonly overflowBilling?: OverflowBillingSnapshot | undefined;
  readonly currentTierId?: string | undefined;
  readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
}

interface ResolvedOverrideTarget {
  readonly targetTier: RunnerTier;
  readonly failClosed: boolean;
  readonly errorMessage?: string | undefined;
}

const UNKNOWN_TIER_LABEL = "unknown";
const PUBLIC_VISIBILITY = "public";
const UNVERIFIED_VISIBILITY = "unverified";
const PRIVATE_CALLER_VISIBILITIES = new Set<string>(["private", "internal"]);

export class PublicRepositoryOverrideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicRepositoryOverrideError";
  }
}

interface CallingRepositoryVisibilityInput {
  readonly callingRepository?: string | undefined;
  readonly envVisibility?: string | undefined;
  readonly eventPath?: string | undefined;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>> | undefined;
}

interface CallingRepositoryVisibilityContext {
  readonly callingRepository?: string | undefined;
  readonly callingRepositoryVisibility?: string | undefined;
  readonly isGitHubActions?: boolean | undefined;
}

function normalizeVisibility(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEventRepositoryVisibility(eventPath: string | undefined): {
  readonly visibility?: string | undefined;
  readonly unreadable: boolean;
} {
  const trimmedPath = eventPath?.trim();
  if (trimmedPath === undefined || trimmedPath.length === 0) {
    return { unreadable: false };
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(trimmedPath, "utf8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.repository)) {
      return { unreadable: false };
    }
    const repository = parsed.repository;
    if (typeof repository.visibility === "string") {
      const normalized = normalizeVisibility(repository.visibility);
      if (normalized !== undefined) {
        return { visibility: normalized, unreadable: false };
      }
    }
    if (typeof repository.private === "boolean") {
      return { visibility: repository.private ? "private" : PUBLIC_VISIBILITY, unreadable: false };
    }
    return { unreadable: false };
  } catch {
    return { unreadable: true };
  }
}

function lookupMappedRepositoryVisibility(
  callingRepository: string | undefined,
  repositoryVisibilityByName: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (callingRepository === undefined || repositoryVisibilityByName === undefined) {
    return undefined;
  }
  const shortName = callingRepository.includes("/")
    ? callingRepository.split("/").slice(1).join("/")
    : callingRepository;
  const candidates = [callingRepository, shortName];
  for (const key of candidates) {
    const direct = normalizeVisibility(repositoryVisibilityByName[key]);
    if (direct !== undefined) {
      return direct;
    }
  }
  const lowered = new Set(candidates.map((item) => item.toLowerCase()));
  for (const [key, value] of Object.entries(repositoryVisibilityByName)) {
    if (lowered.has(key.toLowerCase())) {
      const normalized = normalizeVisibility(value);
      if (normalized !== undefined) {
        return normalized;
      }
    }
  }
  return undefined;
}

export function resolveCallingRepositoryVisibility(
  input: CallingRepositoryVisibilityInput,
): string | undefined {
  const explicitVisibility = normalizeVisibility(input.envVisibility);
  const eventResult = readEventRepositoryVisibility(input.eventPath);
  const mappedVisibility = lookupMappedRepositoryVisibility(
    input.callingRepository,
    input.repositoryVisibilityByName,
  );
  const observed = [eventResult.visibility, explicitVisibility, mappedVisibility];
  if (observed.includes(PUBLIC_VISIBILITY)) {
    return PUBLIC_VISIBILITY;
  }
  if (eventResult.unreadable) {
    return UNVERIFIED_VISIBILITY;
  }
  return eventResult.visibility ?? explicitVisibility ?? mappedVisibility;
}

export function assertRawOverridesAllowedForCallingRepository(
  rawOverrides: unknown,
  context: CallingRepositoryVisibilityContext,
): void {
  if (rawOverrides === undefined) {
    return;
  }
  if (Array.isArray(rawOverrides) && rawOverrides.length === 0) {
    return;
  }
  const visibility = normalizeVisibility(context.callingRepositoryVisibility);
  if (visibility === PUBLIC_VISIBILITY) {
    throw new PublicRepositoryOverrideError(
      "Refused policy.repositoryOverrides in a public repository: private repository names and routing reasons must not be evaluated or logged in public workflows.",
    );
  }
  if (visibility !== undefined) {
    if (PRIVATE_CALLER_VISIBILITIES.has(visibility)) {
      return;
    }
    throw new PublicRepositoryOverrideError(
      `Refused policy.repositoryOverrides: calling repository visibility '${visibility}' is not verified private or internal (fail-closed).`,
    );
  }
  if (context.callingRepository !== undefined || context.isGitHubActions) {
    throw new PublicRepositoryOverrideError(
      "Refused policy.repositoryOverrides: calling repository visibility could not be verified as private or internal (fail-closed).",
    );
  }
}

export function assertOverridesAllowedForCallingRepository(
  policy: FailoverPolicy,
  context: CallingRepositoryVisibilityContext,
): void {
  assertRawOverridesAllowedForCallingRepository(policy.repositoryOverrides, context);
}

function normalizePreviousTierId(
  policy: FailoverPolicy,
  currentTierId: string | undefined,
  fallbackTierId: string,
): { readonly label: string; readonly isKnown: boolean } {
  if (currentTierId === undefined) {
    return { label: fallbackTierId, isKnown: true };
  }
  const matched = findTierById(policy, currentTierId);
  if (matched === undefined) {
    return { label: UNKNOWN_TIER_LABEL, isKnown: false };
  }
  return { label: matched.id, isKnown: true };
}

function isOverflowTierHealthy(
  tier: CappedOverflowTier,
  overflowBilling: OverflowBillingSnapshot | undefined,
): {
  readonly healthy: boolean;
  readonly isUsedUp?: boolean;
  readonly errorMessage?: string | undefined;
} {
  if (tier.meterAdapter === "none") {
    return { healthy: true };
  }
  if (overflowBilling === undefined) {
    return {
      healthy: false,
      errorMessage: `Overflow meter snapshot missing for metered tier '${tier.id}'; holding the repository.`,
    };
  }
  if (overflowBilling.ok && !overflowBilling.configured) {
    return {
      healthy: false,
      errorMessage: `Overflow meter is unconfigured for metered tier '${tier.id}'; refusing repository overflow without live cap verification.`,
    };
  }
  if (!overflowBilling.ok) {
    return {
      healthy: false,
      errorMessage: `Overflow meter error (${overflowBilling.errorCode}): ${overflowBilling.errorMessage}`,
    };
  }
  if (overflowBilling.spendUsd !== null && overflowBilling.spendUsd >= tier.tripUsd) {
    return {
      healthy: false,
      isUsedUp: true,
      errorMessage: `Overflow tier '${tier.id}' reached $${overflowBilling.spendUsd} (>= $${tier.tripUsd} trip threshold).`,
    };
  }
  return { healthy: true };
}

function resolvePreferOverflowTarget(
  policy: FailoverPolicy,
  override: RepositoryRoutingOverride,
  overflowBilling: OverflowBillingSnapshot | undefined,
): ResolvedOverrideTarget {
  const pauseTier = getPauseTier(policy);
  const overflowTier = findOverflowTier(policy, override.tierId);
  if (overflowTier === undefined) {
    return {
      targetTier: pauseTier,
      failClosed: true,
      errorMessage: `No capped-overflow tier found for repository override '${override.repository}'.`,
    };
  }

  const health = isOverflowTierHealthy(overflowTier, overflowBilling);
  if (health.healthy) {
    return { targetTier: overflowTier, failClosed: false };
  }

  return {
    targetTier: pauseTier,
    failClosed: health.isUsedUp !== true,
    errorMessage: health.errorMessage,
  };
}

function resolvePinTierTarget(
  policy: FailoverPolicy,
  override: RepositoryRoutingOverride,
  orgDecision: FailoverDecision,
  overflowBilling: OverflowBillingSnapshot | undefined,
): ResolvedOverrideTarget {
  const pauseTier = getPauseTier(policy);
  const pinnedTier = override.tierId ? findTierById(policy, override.tierId) : undefined;
  if (pinnedTier === undefined) {
    return {
      targetTier: pauseTier,
      failClosed: true,
      errorMessage: `Pinned tier '${override.tierId ?? "(missing)"}' not found for '${override.repository}'.`,
    };
  }

  if (pinnedTier.kind === TIER_KINDS.PRIMARY_BUDGET) {
    const primaryTier = getPrimaryTier(policy);
    if (orgDecision.failClosed || orgDecision.nextTierId !== primaryTier.id) {
      const orgTarget = findTierById(policy, orgDecision.nextTierId) ?? pauseTier;
      return {
        targetTier: orgTarget,
        failClosed: orgDecision.failClosed,
        errorMessage: `Primary budget tier '${primaryTier.id}' is not active at org level (org target: '${orgTarget.id}'); deferring pin to protect hard budget cap.`,
      };
    }
    return { targetTier: pinnedTier, failClosed: false };
  }

  if (pinnedTier.kind === TIER_KINDS.CAPPED_OVERFLOW) {
    const health = isOverflowTierHealthy(pinnedTier, overflowBilling);
    if (health.healthy) {
      return { targetTier: pinnedTier, failClosed: false };
    }
    return {
      targetTier: pauseTier,
      failClosed: health.isUsedUp !== true,
      errorMessage: health.errorMessage,
    };
  }

  return { targetTier: pinnedTier, failClosed: false };
}

function buildOverridePatches(
  targetTier: RunnerTier,
  currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>,
): readonly RoleVariablePatch[] {
  const patches: RoleVariablePatch[] = [];
  for (const variable of SPILLOVER_ROLE_VARIABLES) {
    const previousValue = currentRoleValues[variable] ?? "";
    const nextValue = targetTier.roleTargets[variable];
    if (previousValue !== nextValue) {
      patches.push(
        Object.freeze({
          variable,
          previousValue,
          nextValue,
        }),
      );
    }
  }
  assertSpilloverOnlyPatches(patches);
  return Object.freeze(patches);
}

function evaluateOrgControlPrecedence(
  policy: FailoverPolicy,
  orgDecision: FailoverDecision,
): ResolvedOverrideTarget | undefined {
  const pauseTier = getPauseTier(policy);
  if (orgDecision.overrideApplied) {
    const manualTier = findTierById(policy, orgDecision.nextTierId) ?? pauseTier;
    return {
      targetTier: manualTier,
      failClosed: false,
      errorMessage: `Following explicit org manual override to '${manualTier.id}'.`,
    };
  }
  if (orgDecision.nextTierId === pauseTier.id) {
    return {
      targetTier: pauseTier,
      failClosed: false,
      errorMessage: `Org tier is '${pauseTier.id}'; holding repository paused.`,
    };
  }
  return undefined;
}

export function evaluateRepositoryOverride(
  input: RepositoryOverrideEvaluationInput,
): RepositoryOverrideDecision {
  const { policy, override, orgDecision, overflowBilling, currentRoleValues } = input;
  const orgStateReadable = input.orgStateReadable ?? true;
  const previous = normalizePreviousTierId(policy, input.currentTierId, orgDecision.nextTierId);
  const pauseTier = getPauseTier(policy);

  if (orgDecision.reason === TRANSITION_REASONS.FAIL_CLOSED_INVALID_OVERRIDE) {
    return Object.freeze({
      repository: override.repository,
      strategy: override.strategy,
      reason: override.reason,
      previousTierId: previous.label,
      nextTierId: orgDecision.nextTierId,
      changed: false,
      failClosed: true,
      patches: Object.freeze([]),
      appliedPatchCount: 0,
      errorMessage: "Org manual override was invalid; failing closed with no repository writes.",
    });
  }

  if (override.strategy === REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG) {
    if (!orgStateReadable) {
      return Object.freeze({
        repository: override.repository,
        strategy: override.strategy,
        reason: override.reason,
        previousTierId: previous.label,
        nextTierId: previous.label,
        changed: false,
        failClosed: true,
        patches: Object.freeze([]),
        appliedPatchCount: 0,
        errorMessage: "Org runner state unreadable; refusing inherit-org cleanup.",
      });
    }
    const hasManagedMarker = input.currentTierId !== undefined;
    return Object.freeze({
      repository: override.repository,
      strategy: override.strategy,
      reason: override.reason,
      previousTierId: previous.label,
      nextTierId: orgDecision.nextTierId,
      changed: hasManagedMarker,
      failClosed: false,
      patches: Object.freeze([]),
      appliedPatchCount: 0,
    });
  }

  let resolved = evaluateOrgControlPrecedence(policy, orgDecision);
  if (resolved === undefined) {
    switch (override.strategy) {
      case REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW:
        resolved = resolvePreferOverflowTarget(policy, override, overflowBilling);
        break;
      case REPOSITORY_ROUTING_STRATEGIES.PIN_TIER:
        resolved = resolvePinTierTarget(policy, override, orgDecision, overflowBilling);
        break;
    }
  }

  if (!orgStateReadable && resolved.targetTier.id !== pauseTier.id) {
    return Object.freeze({
      repository: override.repository,
      strategy: override.strategy,
      reason: override.reason,
      previousTierId: previous.label,
      nextTierId: previous.label,
      changed: false,
      failClosed: true,
      patches: Object.freeze([]),
      appliedPatchCount: 0,
      errorMessage:
        "Org runner state unreadable; holding current repository tier (only transitions to pause are permitted).",
    });
  }

  const patches = resolved.failClosed
    ? Object.freeze([])
    : buildOverridePatches(resolved.targetTier, currentRoleValues);
  const missingMarker = input.currentTierId === undefined;
  const changed =
    !resolved.failClosed &&
    (missingMarker ||
      !previous.isKnown ||
      previous.label !== resolved.targetTier.id ||
      patches.length > 0);

  return Object.freeze({
    repository: override.repository,
    strategy: override.strategy,
    reason: override.reason,
    previousTierId: previous.label,
    nextTierId: resolved.failClosed ? previous.label : resolved.targetTier.id,
    changed,
    failClosed: resolved.failClosed,
    patches,
    appliedPatchCount: 0,
    ...(resolved.errorMessage === undefined ? {} : { errorMessage: resolved.errorMessage }),
  });
}

export function policyNeedsOverflowMeterForOverrides(
  policy: FailoverPolicy,
): CappedOverflowTier | undefined {
  for (const override of policy.repositoryOverrides) {
    if (override.strategy === REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW) {
      const tier = findOverflowTier(policy, override.tierId);
      if (tier !== undefined) {
        return tier;
      }
    }
    if (
      override.strategy === REPOSITORY_ROUTING_STRATEGIES.PIN_TIER &&
      override.tierId !== undefined
    ) {
      const tier = findOverflowTier(policy, override.tierId);
      if (tier !== undefined) {
        return tier;
      }
    }
  }
  return undefined;
}
