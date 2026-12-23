import fs from "node:fs";
import path from "node:path";

import {
  type FailoverPolicy,
  type FreeMinutesTier,
  type PaidMeteredTier,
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPositiveNumber(
  source: Record<string, unknown>,
  field: string,
  context: string,
): number {
  const value = source[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new PolicyValidationError(
      `${context}.${field} must be a finite number greater than 0`,
    );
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
    throw new PolicyValidationError(
      `${context}.${field} must be a finite number >= 0`,
    );
  }
  return value;
}

function readNonEmptyString(
  source: Record<string, unknown>,
  field: string,
  context: string,
): string {
  const value = source[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PolicyValidationError(
      `${context}.${field} must be a non-empty string`,
    );
  }
  return value.trim();
}

export function isProtectedHostedRoleVariable(variableName: string): boolean {
  return (
    PROTECTED_ROLE_SET.has(variableName) ||
    variableName.startsWith(PROTECTED_HOSTED_ROLE_PREFIX)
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
    if (isProtectedHostedRoleVariable(patch.variable)) {
      throw new ProtectedRoleViolationError(patch.variable);
    }
    if (!isSpilloverRoleVariable(patch.variable)) {
      throw new ProtectedRoleViolationError(patch.variable);
    }
  }
}

function validateRoleTargets(
  rawTargets: unknown,
  context: string,
): SpilloverRoleTargets {
  if (!isPlainRecord(rawTargets)) {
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
  const light = readNonEmptyString(
    rawTargets,
    "RUNNER_ROLE_LIGHT",
    `${context}.roleTargets`,
  );
  const build = readNonEmptyString(
    rawTargets,
    "RUNNER_ROLE_BUILD",
    `${context}.roleTargets`,
  );
  const agent = readNonEmptyString(
    rawTargets,
    "RUNNER_ROLE_AGENT",
    `${context}.roleTargets`,
  );
  return Object.freeze({
    RUNNER_ROLE_LIGHT: light,
    RUNNER_ROLE_BUILD: build,
    RUNNER_ROLE_AGENT: agent,
  });
}

function validatePrimaryTier(
  raw: Record<string, unknown>,
  id: string,
  displayName: string,
  roleTargets: SpilloverRoleTargets,
  context: string,
): PrimaryBudgetTier {
  const monthlyBudgetUsd = readPositiveNumber(raw, "monthlyBudgetUsd", context);
  const tripPercent = readPositiveNumber(raw, "tripPercent", context);
  const hardAlertPercent = readPositiveNumber(raw, "hardAlertPercent", context);
  const protectedReservePercent = readNonNegativeNumber(
    raw,
    "protectedReservePercent",
    context,
  );
  if (tripPercent > 100 || hardAlertPercent > 100) {
    throw new PolicyValidationError(
      `${context} percentages must not exceed 100`,
    );
  }
  if (hardAlertPercent < tripPercent) {
    throw new PolicyValidationError(
      `${context}.hardAlertPercent must be >= tripPercent`,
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

function validateFreeMinutesTier(
  raw: Record<string, unknown>,
  id: string,
  displayName: string,
  roleTargets: SpilloverRoleTargets,
  context: string,
): FreeMinutesTier {
  const freeMinutesCap = readPositiveNumber(raw, "freeMinutesCap", context);
  const tripMinutes = readPositiveNumber(raw, "tripMinutes", context);
  if (tripMinutes > freeMinutesCap) {
    throw new PolicyValidationError(
      `${context}.tripMinutes must not exceed freeMinutesCap`,
    );
  }
  return Object.freeze({
    id,
    displayName,
    kind: TIER_KINDS.FREE_MINUTES,
    freeMinutesCap,
    tripMinutes,
    roleTargets,
  });
}

function validatePaidMeteredTier(
  raw: Record<string, unknown>,
  id: string,
  displayName: string,
  roleTargets: SpilloverRoleTargets,
  context: string,
): PaidMeteredTier {
  const ratePerMinuteUsd = readPositiveNumber(raw, "ratePerMinuteUsd", context);
  const softAlertUsd = readPositiveNumber(raw, "softAlertUsd", context);
  const hardStopUsd = readPositiveNumber(raw, "hardStopUsd", context);
  if (hardStopUsd < softAlertUsd) {
    throw new PolicyValidationError(
      `${context}.hardStopUsd must be >= softAlertUsd`,
    );
  }
  return Object.freeze({
    id,
    displayName,
    kind: TIER_KINDS.PAID_METERED,
    ratePerMinuteUsd,
    softAlertUsd,
    hardStopUsd,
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
  if (!isPlainRecord(rawTier)) {
    throw new PolicyValidationError(`${context} must be an object`);
  }
  const id = readNonEmptyString(rawTier, "id", context);
  if (!TIER_ID_PATTERN.test(id)) {
    throw new PolicyValidationError(`${context}.id must be kebab-case`);
  }
  const displayName = readNonEmptyString(rawTier, "displayName", context);
  const roleTargets = validateRoleTargets(rawTier.roleTargets, context);
  const kind = readNonEmptyString(rawTier, "kind", context);

  switch (kind) {
    case TIER_KINDS.PRIMARY_BUDGET:
      return validatePrimaryTier(
        rawTier,
        id,
        displayName,
        roleTargets,
        context,
      );
    case TIER_KINDS.FREE_MINUTES:
      return validateFreeMinutesTier(
        rawTier,
        id,
        displayName,
        roleTargets,
        context,
      );
    case TIER_KINDS.PAID_METERED:
      return validatePaidMeteredTier(
        rawTier,
        id,
        displayName,
        roleTargets,
        context,
      );
    case TIER_KINDS.PAUSE:
      return validatePauseTier(id, displayName, roleTargets);
    default:
      throw new PolicyValidationError(
        `${context}.kind '${kind}' is not a supported tier kind`,
      );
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
  const unexpected = [...actual].filter(
    (item) => !expected.includes(item as T),
  );
  if (missing.length > 0 || unexpected.length > 0) {
    throw new PolicyValidationError(
      `${field} must contain exactly [${expected.join(", ")}]`,
    );
  }
  return Object.freeze([...expected]);
}

export function validateFailoverPolicy(rawPolicy: unknown): FailoverPolicy {
  if (!isPlainRecord(rawPolicy)) {
    throw new PolicyValidationError("policy root must be an object");
  }
  if (rawPolicy.schemaVersion !== POLICY_SCHEMA_VERSION) {
    throw new PolicyValidationError(
      `schemaVersion must equal ${POLICY_SCHEMA_VERSION}`,
    );
  }
  if (!isPlainRecord(rawPolicy.billingLagNoticeHours)) {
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

  const extrapolationDays = readPositiveNumber(
    rawPolicy,
    "extrapolationDays",
    "policy",
  );
  const maxRequeuesPerRunKey = readNonNegativeNumber(
    rawPolicy,
    "maxRequeuesPerRunKey",
    "policy",
  );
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
  if (
    primaryTier === undefined ||
    primaryTier.kind !== TIER_KINDS.PRIMARY_BUDGET
  ) {
    throw new PolicyValidationError(
      `tiers[0] must be kind '${TIER_KINDS.PRIMARY_BUDGET}'`,
    );
  }
  const finalTier = tiers.at(-1);
  if (finalTier === undefined || finalTier.kind !== TIER_KINDS.PAUSE) {
    throw new PolicyValidationError(
      `final tier must be kind '${TIER_KINDS.PAUSE}'`,
    );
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

export function findTierById(
  policy: FailoverPolicy,
  tierId: string,
): RunnerTier | undefined {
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
