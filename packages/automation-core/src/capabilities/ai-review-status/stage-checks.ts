import {
  type AiReviewStatusConfig,
  AUTOMATION_OFF_PROVENANCE,
  DEFAULT_AI_REVIEW_STATUS_CONFIG,
  DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH,
  DEGRADED_DETERMINISTIC_PROVENANCE,
  type DegradationStatusInput,
  type EvaluateAiReviewStatusInput,
  type OwnerReleaseVerification,
  type ResolvedAiReviewStatusConfig,
  type ReviewStageVerdictsInput,
  type StageKey,
  type StageVerdictInput,
} from "./types.ts";

const SHA40_RE = /^[0-9a-f]{40}$/u;

const DEGRADED_PROVENANCES: ReadonlySet<string> = new Set([
  AUTOMATION_OFF_PROVENANCE,
  DEGRADED_DETERMINISTIC_PROVENANCE,
]);

export interface StageAnalysis {
  readonly failedStages: readonly StageKey[];
  readonly hardSecurityFailure: boolean;
  readonly unexpectedSkippedStages: readonly StageKey[];
  readonly degradedStages: readonly StageKey[];
  readonly heldStages: readonly StageKey[];
  readonly intentionalSkippedStages: readonly StageKey[];
  readonly notes: readonly string[];
}

export function normalizeSha40(raw: string | undefined): string {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return SHA40_RE.test(normalized) ? normalized : "";
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function firstNonEmptyString(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return undefined;
}

function resolveBoundedInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) return fallback;
  return Math.min(value, max);
}

function resolveAllowedOption<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function resolveAiReviewStatusConfig(
  config?: AiReviewStatusConfig,
  inputTargetUrl?: string,
): ResolvedAiReviewStatusConfig {
  const context = firstNonEmptyString(config?.context) ?? DEFAULT_AI_REVIEW_STATUS_CONFIG.context;
  const targetUrl = firstNonEmptyString(inputTargetUrl, config?.targetUrl);
  const maxDescriptionLength = resolveBoundedInt(
    config?.maxDescriptionLength,
    16,
    DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH,
    DEFAULT_AI_REVIEW_STATUS_CONFIG.maxDescriptionLength,
  );
  const dependabotDailyLimit = resolveBoundedInt(
    config?.dependabotDailyLimit,
    1,
    Number.MAX_SAFE_INTEGER,
    DEFAULT_AI_REVIEW_STATUS_CONFIG.dependabotDailyLimit,
  );

  return Object.freeze({
    context,
    ...(targetUrl === undefined ? {} : { targetUrl }),
    maxDescriptionLength,
    holdState: resolveAllowedOption(config?.holdState, ["failure", "pending"] as const, "failure"),
    retargetState: resolveAllowedOption(
      config?.retargetState,
      ["failure", "pending"] as const,
      DEFAULT_AI_REVIEW_STATUS_CONFIG.retargetState,
    ),
    draftMode: resolveAllowedOption(
      config?.draftMode,
      ["skip", "pending"] as const,
      DEFAULT_AI_REVIEW_STATUS_CONFIG.draftMode,
    ),
    partialManualReviewPolicy: resolveAllowedOption(
      config?.partialManualReviewPolicy,
      ["skip", "pending"] as const,
      DEFAULT_AI_REVIEW_STATUS_CONFIG.partialManualReviewPolicy,
    ),
    dependabotDailyLimit,
    criticalPathDegradedPolicy: resolveAllowedOption(
      config?.criticalPathDegradedPolicy,
      ["fail-closed", "fail-open"] as const,
      "fail-closed",
    ),
    nonCriticalPathDegradedPolicy: resolveAllowedOption(
      config?.nonCriticalPathDegradedPolicy,
      ["fail-open", "fail-closed"] as const,
      config?.nonCriticalPathDegradedPolicy === undefined
        ? DEFAULT_AI_REVIEW_STATUS_CONFIG.nonCriticalPathDegradedPolicy
        : "fail-closed",
    ),
  });
}

export function boundDescription(text: string, maxLength: number): string {
  const singleLine = text.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

export function isExplicitTrue(value: unknown): boolean {
  return typeof value === "boolean" && value;
}

export function isExplicitFalse(value: unknown): boolean {
  return typeof value === "boolean" && !value;
}

export function hasExplicitCriticalSignal(input: EvaluateAiReviewStatusInput): boolean {
  return (
    input.policyTier === "hold-critical" ||
    isExplicitTrue(input.criticalPath) ||
    isExplicitTrue(input.securitySensitive)
  );
}

export function isCriticalPathChange(input: EvaluateAiReviewStatusInput): boolean {
  if (hasExplicitCriticalSignal(input)) return true;
  if (input.policyTier === "allow" || input.policyTier === "allow-with-digest") return false;
  if (isExplicitFalse(input.criticalPath) || isExplicitFalse(input.securitySensitive)) return false;
  return true;
}

export function isOwnerReleaseValidForHead(
  ownerRelease: OwnerReleaseVerification | undefined,
  headSha: string,
): boolean {
  if (!isExplicitTrue(ownerRelease?.valid)) return false;
  const normalizedHead = normalizeSha40(headSha);
  const matchedSha = normalizeSha40(ownerRelease?.matchedSha);
  return normalizedHead !== "" && matchedSha === normalizedHead;
}

function isStageDegradedSkip(stage: StageVerdictInput): boolean {
  if (stage.skipKind === "degraded") return true;
  const provenance = (stage.provenance ?? "").trim();
  return provenance !== "" && DEGRADED_PROVENANCES.has(provenance);
}

interface StageClassificationBuckets {
  readonly failedStages: StageKey[];
  readonly unexpectedSkippedStages: StageKey[];
  readonly degradedStages: StageKey[];
  readonly heldStages: StageKey[];
  readonly intentionalSkippedStages: StageKey[];
  readonly notes: string[];
}

function classifyIntentionalOrDisabledSkip(
  key: StageKey,
  stage: StageVerdictInput,
  securitySensitive: boolean,
  buckets: StageClassificationBuckets,
): boolean {
  if (stage.skipKind !== "stage-disabled" && stage.skipKind !== "intentional-policy") {
    return false;
  }
  if (key === "security" && securitySensitive) {
    buckets.unexpectedSkippedStages.push(key);
    buckets.notes.push(
      `security stage marked ${stage.skipKind} while securitySensitive=true; failing closed`,
    );
    return true;
  }
  buckets.intentionalSkippedStages.push(key);
  if (stage.skipKind === "stage-disabled") {
    buckets.notes.push(`${key} stage disabled by repository configuration`);
  } else {
    const reason = stage.skipReason ? ` (${stage.skipReason})` : "";
    buckets.notes.push(`${key} stage intentionally skipped by policy${reason}`);
  }
  return true;
}

function classifySkippedStage(params: {
  readonly key: StageKey;
  readonly stage: StageVerdictInput;
  readonly isBlocking: boolean;
  readonly securitySensitive: boolean;
  readonly declaredDegraded: boolean;
  readonly buckets: StageClassificationBuckets;
}): void {
  const { key, stage, isBlocking, securitySensitive, declaredDegraded, buckets } = params;
  if (!isBlocking) {
    const kind =
      isStageDegradedSkip(stage) || declaredDegraded
        ? "degraded"
        : (stage.skipKind ?? "unspecified");
    buckets.notes.push(`non-blocking ${key} stage skipped (${kind}; advisory)`);
    return;
  }
  if (isStageDegradedSkip(stage) || declaredDegraded) {
    buckets.degradedStages.push(key);
    buckets.notes.push(`${key} stage skipped due to degraded execution`);
    return;
  }
  if (classifyIntentionalOrDisabledSkip(key, stage, securitySensitive, buckets)) {
    return;
  }
  buckets.unexpectedSkippedStages.push(key);
  const kind = stage.skipKind ?? "unspecified";
  buckets.notes.push(`${key} stage skipped (${kind}) without valid policy exemption`);
}

function recordUnexpectedStage(
  key: StageKey,
  isBlocking: boolean,
  note: string,
  buckets: StageClassificationBuckets,
): { readonly hardSecurityFailure: boolean } {
  if (isBlocking) {
    buckets.unexpectedSkippedStages.push(key);
    buckets.notes.push(note);
  }
  return { hardSecurityFailure: false };
}

function classifyMissingStage(
  key: StageKey,
  isBlocking: boolean,
  declaredDegraded: boolean,
  buckets: StageClassificationBuckets,
): { readonly hardSecurityFailure: boolean } {
  if (!declaredDegraded) {
    return recordUnexpectedStage(key, isBlocking, `${key} stage verdict is missing`, buckets);
  }
  if (isBlocking) {
    buckets.degradedStages.push(key);
    buckets.notes.push(`${key} stage verdict missing during declared degradation`);
  } else {
    buckets.notes.push(`non-blocking ${key} stage verdict missing during degradation (advisory)`);
  }
  return { hardSecurityFailure: false };
}

function classifySingleStage(params: {
  readonly key: StageKey;
  readonly stage: StageVerdictInput;
  readonly securitySensitive: boolean;
  readonly declaredDegraded: boolean;
  readonly buckets: StageClassificationBuckets;
}): { readonly hardSecurityFailure: boolean } {
  const { key, stage, securitySensitive, declaredDegraded, buckets } = params;
  const isBlocking =
    key === "spec" ? isExplicitTrue(stage?.blocking) : !isExplicitFalse(stage?.blocking);

  if (!stage || typeof stage !== "object") {
    return recordUnexpectedStage(key, isBlocking, `${key} stage entry is missing`, buckets);
  }

  switch (stage.verdict) {
    case "pass":
      return { hardSecurityFailure: false };
    case "fail":
    case "changes-requested":
      if (isBlocking) {
        buckets.failedStages.push(key);
        buckets.notes.push(`${key} stage ended with '${stage.verdict}'`);
        return { hardSecurityFailure: key === "security" && stage.verdict === "fail" };
      }
      buckets.notes.push(`non-blocking ${key} stage ended with '${stage.verdict}' (advisory)`);
      return { hardSecurityFailure: false };
    case "hold":
    case "escalate":
      if (isBlocking) {
        buckets.heldStages.push(key);
        buckets.notes.push(`${key} stage requested '${stage.verdict}'`);
      }
      return { hardSecurityFailure: false };
    case "missing":
      return classifyMissingStage(key, isBlocking, declaredDegraded, buckets);
    case "skip":
      classifySkippedStage({
        key,
        stage,
        isBlocking,
        securitySensitive,
        declaredDegraded,
        buckets,
      });
      return { hardSecurityFailure: false };
    default:
      return recordUnexpectedStage(
        key,
        isBlocking,
        `${key} stage has unrecognized verdict '${String(stage.verdict ?? "")}'`,
        buckets,
      );
  }
}

export function analyzeReviewStages(
  stages: ReviewStageVerdictsInput,
  securitySensitive: boolean,
  degradation?: DegradationStatusInput,
): StageAnalysis {
  const buckets: StageClassificationBuckets = {
    failedStages: [],
    unexpectedSkippedStages: [],
    degradedStages: [],
    heldStages: [],
    intentionalSkippedStages: [],
    notes: [],
  };
  let hardSecurityFailure = false;
  const declaredDegradedSet: ReadonlySet<StageKey> =
    degradation && degradation.kind !== "none"
      ? new Set(degradation.degradedStages ?? [])
      : new Set();

  const entries: readonly (readonly [StageKey, StageVerdictInput])[] = [
    ["code", stages.code],
    ["security", stages.security],
    ...(stages.spec ? ([["spec", stages.spec]] as const) : []),
  ];

  for (const [key, stage] of entries) {
    const res = classifySingleStage({
      key,
      stage,
      securitySensitive,
      declaredDegraded: declaredDegradedSet.has(key),
      buckets,
    });
    if (res.hardSecurityFailure) {
      hardSecurityFailure = true;
    }
  }

  const allCoreDisabledOrSkipped =
    buckets.failedStages.length === 0 &&
    buckets.heldStages.length === 0 &&
    buckets.unexpectedSkippedStages.length === 0 &&
    buckets.degradedStages.length === 0 &&
    buckets.intentionalSkippedStages.includes("code") &&
    buckets.intentionalSkippedStages.includes("security");
  if (allCoreDisabledOrSkipped) {
    buckets.unexpectedSkippedStages.push("code", "security");
    buckets.notes.push("both code and security stages were skipped; failing closed");
  }

  return Object.freeze({
    failedStages: Object.freeze(buckets.failedStages),
    hardSecurityFailure,
    unexpectedSkippedStages: Object.freeze(buckets.unexpectedSkippedStages),
    degradedStages: Object.freeze(buckets.degradedStages),
    heldStages: Object.freeze(buckets.heldStages),
    intentionalSkippedStages: Object.freeze(buckets.intentionalSkippedStages),
    notes: Object.freeze(buckets.notes),
  });
}
