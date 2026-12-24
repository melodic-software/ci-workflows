import fs from "node:fs";
import path from "node:path";

import { isPlainObject } from "#automation-core/types";

import {
  type CappedOverflowTier,
  type FailoverPolicy,
  OVERFLOW_METER_ADAPTERS,
  OVERFLOW_TRUST_BOUNDARIES,
  type OverflowMeterAdapter,
  type OverflowTrustBoundary,
  type PauseTier,
  POLICY_SCHEMA_VERSION,
  PROTECTED_HOSTED_ROLE_PREFIX,
  PROTECTED_HOSTED_ROLE_VARIABLES,
  type PrimaryBudgetTier,
  type ProtectedHostedRoleVariable,
  type RoleVariablePatch,
  type RunnerTier,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleTargets,
  type SpilloverRoleVariable,
  TIER_KINDS,
} from "./types.ts";

const TIER_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const DEFAULT_POLICY_FILENAME = "runner-tiers.json";
const SPILLOVER_ROLE_SET = new Set<string>(SPILLOVER_ROLE_VARIABLES);
const PROTECTED_ROLE_SET = new Set<string>(PROTECTED_HOSTED_ROLE_VARIABLES);
const OVERFLOW_TRUST_BOUNDARY_SET = new Set<string>(OVERFLOW_TRUST_BOUNDARIES);
const OVERFLOW_METER_ADAPTER_SET = new Set<string>(OVERFLOW_METER_ADAPTERS);

export const MAX_OVERFLOW_BUDGET_CAP_USD = 100;

export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyValidationError";
  }
}

export class ProtectedRoleViolationError extends Error {
  constructor(variableName: string) {
    super(
      `Refused to emit or apply patch for protected runner role variable '${variableName}'. Only ${SPILLOVER_ROLE_VARIABLES.join(", ")} may be mutated.`,
    );
    this.name = "ProtectedRoleViolationError";
  }
}

function readPositiveNumber(
  source: Record<string, unknown>,
  field: string,
  context: string,
): number {
  const value = source[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new PolicyValidationError(`${context}.${field} must be a finite number greater than 0`);
  }
  return value;
}

function readNonNegativeNumber(
  source: Record<string, unknown>,
  field: string,
  context: string,
): number {
  const value = source[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new PolicyValidationError(`${context}.${field} must be a finite number >= 0`);
  }
  return value;
}

function readIntegerInRange(
  source: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number {
  const value = Number.isInteger(source[field]) ? Number(source[field]) : Number.NaN;
  if (value >= min && value <= max) {
    return value;
  }
  throw new PolicyValidationError(`policy.${field} must be an integer in [${min}, ${max}]`);
}

function readNonEmptyString(
  source: Record<string, unknown>,
  field: string,
  context: string,
): string {
  const value = source[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PolicyValidationError(`${context}.${field} must be a non-empty string`);
  }
  return value.trim();
}

export function isProtectedHostedRoleVariable(variableName: string): boolean {
  return (
    PROTECTED_ROLE_SET.has(variableName) || variableName.startsWith(PROTECTED_HOSTED_ROLE_PREFIX)
  );
}

export function isSpilloverRoleVariable(
  variableName: string,
): variableName is SpilloverRoleVariable {
  return SPILLOVER_ROLE_SET.has(variableName);
}

export function assertSpilloverOnlyPatches(
  patches: readonly {
    readonly variable: string;
    readonly previousValue: string;
    readonly nextValue: string;
  }[],
): asserts patches is readonly RoleVariablePatch[] {
  for (const patch of patches) {
    if (!isSpilloverRoleVariable(patch.variable)) {
      throw new ProtectedRoleViolationError(patch.variable);
    }
  }
}

function validateRoleTargets(rawTargets: unknown, context: string): SpilloverRoleTargets {
  if (!isPlainObject(rawTargets)) {
    throw new PolicyValidationError(`${context}.roleTargets must be an object`);
  }
  for (const key of Object.keys(rawTargets)) {
    if (isProtectedHostedRoleVariable(key)) {
      throw new ProtectedRoleViolationError(key);
    }
    if (!isSpilloverRoleVariable(key)) {
      throw new PolicyValidationError(
        `${context}.roleTargets contains unsupported variable '${key}'`,
      );
    }
  }
  const light = readNonEmptyString(rawTargets, "RUNNER_ROLE_LIGHT", `${context}.roleTargets`);
  const build = readNonEmptyString(rawTargets, "RUNNER_ROLE_BUILD", `${context}.roleTargets`);
  const agent = readNonEmptyString(rawTargets, "RUNNER_ROLE_AGENT", `${context}.roleTargets`);
  return Object.freeze({
    RUNNER_ROLE_LIGHT: light,
    RUNNER_ROLE_BUILD: build,
    RUNNER_ROLE_AGENT: agent,
  });
}

interface TierValidationBase {
  readonly raw: Record<string, unknown>;
  readonly id: string;
  readonly displayName: string;
  readonly roleTargets: SpilloverRoleTargets;
  readonly context: string;
}

function validatePrimaryTier({
  raw,
  id,
  displayName,
  roleTargets,
  context,
}: TierValidationBase): PrimaryBudgetTier {
  const monthlyBudgetUsd = readPositiveNumber(raw, "monthlyBudgetUsd", context);
  const tripPercent = readPositiveNumber(raw, "tripPercent", context);
  const hardAlertPercent = readPositiveNumber(raw, "hardAlertPercent", context);
  const protectedReservePercent = readNonNegativeNumber(raw, "protectedReservePercent", context);
  if (tripPercent > 100 || hardAlertPercent > 100) {
    throw new PolicyValidationError(`${context} percentages must not exceed 100`);
  }
  if (hardAlertPercent <= tripPercent) {
    throw new PolicyValidationError(`${context}.hardAlertPercent must be greater than tripPercent`);
  }
  if (tripPercent + protectedReservePercent > 100) {
    throw new PolicyValidationError(
      `${context}: tripPercent + protectedReservePercent must not exceed 100`,
    );
  }
  return Object.freeze({
    id,
    displayName,
    kind: TIER_KINDS.PRIMARY_BUDGET,
    monthlyBudgetUsd,
    tripPercent,
    hardAlertPercent,
    protectedReservePercent,
    roleTargets,
  });
}

function validateCappedOverflowTier({
  raw,
  id,
  displayName,
  roleTargets,
  context,
}: TierValidationBase): CappedOverflowTier {
  const meterAdapter = readNonEmptyString(raw, "meterAdapter", context);
  if (!OVERFLOW_METER_ADAPTER_SET.has(meterAdapter)) {
    throw new PolicyValidationError(
      `${context}.meterAdapter '${meterAdapter}' must be one of [${OVERFLOW_METER_ADAPTERS.join(", ")}]`,
    );
  }
  const monthlyBudgetCapUsd = readPositiveNumber(raw, "monthlyBudgetCapUsd", context);
  if (monthlyBudgetCapUsd > MAX_OVERFLOW_BUDGET_CAP_USD) {
    throw new PolicyValidationError(
      `${context}.monthlyBudgetCapUsd must not exceed ${MAX_OVERFLOW_BUDGET_CAP_USD}`,
    );
  }
  const tripUsd = readPositiveNumber(raw, "tripUsd", context);
  if (tripUsd >= monthlyBudgetCapUsd) {
    throw new PolicyValidationError(
      `${context}.tripUsd must be strictly less than monthlyBudgetCapUsd`,
    );
  }
  if (typeof raw.providerHardCutoffRequired !== "boolean" || !raw.providerHardCutoffRequired) {
    throw new PolicyValidationError(
      `${context}.providerHardCutoffRequired must be true (uncapped pay-as-you-go tiers are forbidden)`,
    );
  }
  const trustBoundary = readNonEmptyString(raw, "trustBoundary", context);
  if (!OVERFLOW_TRUST_BOUNDARY_SET.has(trustBoundary)) {
    throw new PolicyValidationError(
      `${context}.trustBoundary '${trustBoundary}' must be one of [${OVERFLOW_TRUST_BOUNDARIES.join(", ")}]`,
    );
  }
  return Object.freeze({
    id,
    displayName,
    kind: TIER_KINDS.CAPPED_OVERFLOW,
    meterAdapter: meterAdapter as OverflowMeterAdapter,
    monthlyBudgetCapUsd,
    tripUsd,
    providerHardCutoffRequired: true,
    trustBoundary: trustBoundary as OverflowTrustBoundary,
    roleTargets,
  });
}

function validatePauseTier(
  id: string,
  displayName: string,
  roleTargets: SpilloverRoleTargets,
): PauseTier {
  return Object.freeze({
    id,
    displayName,
    kind: TIER_KINDS.PAUSE,
    roleTargets,
  });
}

function validateTier(rawTier: unknown, index: number): RunnerTier {
  const context = `tiers[${index}]`;
  if (!isPlainObject(rawTier)) {
    throw new PolicyValidationError(`${context} must be an object`);
  }
  const id = readNonEmptyString(rawTier, "id", context);
  if (!TIER_ID_PATTERN.test(id)) {
    throw new PolicyValidationError(`${context}.id must be kebab-case`);
  }
  const displayName = readNonEmptyString(rawTier, "displayName", context);
  const roleTargets = validateRoleTargets(rawTier.roleTargets, context);
  const kind = readNonEmptyString(rawTier, "kind", context);
  const base: TierValidationBase = {
    raw: rawTier,
    id,
    displayName,
    roleTargets,
    context,
  };

  switch (kind) {
    case TIER_KINDS.PRIMARY_BUDGET:
      return validatePrimaryTier(base);
    case TIER_KINDS.CAPPED_OVERFLOW:
      return validateCappedOverflowTier(base);
    case TIER_KINDS.PAUSE:
      return validatePauseTier(id, displayName, roleTargets);
    default:
      throw new PolicyValidationError(`${context}.kind '${kind}' is not a supported tier kind`);
  }
}

function validateRoleList<T extends string>(
  rawList: unknown,
  expected: readonly T[],
  field: string,
): readonly T[] {
  if (!Array.isArray(rawList)) {
    throw new PolicyValidationError(`${field} must be an array`);
  }
  const actual = new Set(rawList.map(String));
  const missing = expected.filter((item) => !actual.has(item));
  const unexpected = [...actual].filter((item) => !expected.includes(item as T));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new PolicyValidationError(`${field} must contain exactly [${expected.join(", ")}]`);
  }
  return Object.freeze([...expected]);
}

export function validateFailoverPolicy(rawPolicy: unknown): FailoverPolicy {
  if (!isPlainObject(rawPolicy)) {
    throw new PolicyValidationError("policy root must be an object");
  }
  if (rawPolicy.schemaVersion !== POLICY_SCHEMA_VERSION) {
    throw new PolicyValidationError(`schemaVersion must equal ${POLICY_SCHEMA_VERSION}`);
  }
  if (!isPlainObject(rawPolicy.billingLagNoticeHours)) {
    throw new PolicyValidationError("billingLagNoticeHours must be an object");
  }
  const minLag = readNonNegativeNumber(
    rawPolicy.billingLagNoticeHours,
    "min",
    "billingLagNoticeHours",
  );
  const maxLag = readNonNegativeNumber(
    rawPolicy.billingLagNoticeHours,
    "max",
    "billingLagNoticeHours",
  );
  if (maxLag < minLag) {
    throw new PolicyValidationError("billingLagNoticeHours.max must be >= min");
  }

  const extrapolationDays = readIntegerInRange(rawPolicy, "extrapolationDays", 1, 31);
  const maxRequeuesPerRunKey = readIntegerInRange(rawPolicy, "maxRequeuesPerRunKey", 0, 5);
  const protectedRoles = validateRoleList<ProtectedHostedRoleVariable>(
    rawPolicy.protectedRoles,
    PROTECTED_HOSTED_ROLE_VARIABLES,
    "protectedRoles",
  );
  const spilloverRoles = validateRoleList<SpilloverRoleVariable>(
    rawPolicy.spilloverRoles,
    SPILLOVER_ROLE_VARIABLES,
    "spilloverRoles",
  );

  if (!Array.isArray(rawPolicy.tiers) || rawPolicy.tiers.length < 2) {
    throw new PolicyValidationError("tiers must declare at least 2 tiers");
  }
  const tiers = rawPolicy.tiers.map((tier, index) => validateTier(tier, index));

  const seenIds = new Set<string>();
  for (const tier of tiers) {
    if (seenIds.has(tier.id)) {
      throw new PolicyValidationError(`duplicate tier id '${tier.id}'`);
    }
    seenIds.add(tier.id);
  }

  const primaryTier = tiers[0];
  if (primaryTier === undefined || primaryTier.kind !== TIER_KINDS.PRIMARY_BUDGET) {
    throw new PolicyValidationError(`tiers[0] must be kind '${TIER_KINDS.PRIMARY_BUDGET}'`);
  }
  const finalTier = tiers.at(-1);
  if (finalTier === undefined || finalTier.kind !== TIER_KINDS.PAUSE) {
    throw new PolicyValidationError(`final tier must be kind '${TIER_KINDS.PAUSE}'`);
  }
  const overflowTierCount = tiers.filter((tier) => tier.kind === TIER_KINDS.CAPPED_OVERFLOW).length;
  if (overflowTierCount > 1) {
    throw new PolicyValidationError("tiers must declare at most 1 capped-overflow tier");
  }

  return Object.freeze({
    schemaVersion: POLICY_SCHEMA_VERSION,
    billingLagNoticeHours: Object.freeze({ min: minLag, max: maxLag }),
    extrapolationDays,
    maxRequeuesPerRunKey,
    protectedRoles,
    spilloverRoles,
    tiers: Object.freeze(tiers),
  });
}

export function getPrimaryTier(policy: FailoverPolicy): PrimaryBudgetTier {
  const first = policy.tiers[0];
  if (first === undefined || first.kind !== TIER_KINDS.PRIMARY_BUDGET) {
    throw new PolicyValidationError(
      `primary tier missing or not kind '${TIER_KINDS.PRIMARY_BUDGET}'`,
    );
  }
  return first;
}

export function findTierById(policy: FailoverPolicy, tierId: string): RunnerTier | undefined {
  return policy.tiers.find((tier) => tier.id === tierId);
}

export function defaultPolicyPath(): string {
  return path.join(import.meta.dirname, DEFAULT_POLICY_FILENAME);
}

export function loadFailoverPolicy(policyPath?: string): FailoverPolicy {
  const resolved = policyPath ? path.resolve(policyPath) : defaultPolicyPath();
  const rawText = fs.readFileSync(resolved, "utf8");
  return validateFailoverPolicy(JSON.parse(rawText));
}
