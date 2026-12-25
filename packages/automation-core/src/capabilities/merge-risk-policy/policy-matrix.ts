import { evaluateActorTrust } from "./actor-trust.ts";
import { evaluateBlastRadius } from "./blast-radius.ts";
import { evaluateChangeDirection } from "./change-direction.ts";
import { verifyOwnerReleaseReceipt } from "./owner-release.ts";
import type {
  ActorTrustLevel,
  BlastRadius,
  ChangeDirection,
  EvaluateMergeRiskPolicyInput,
  MergeRiskPolicyDecision,
  RiskPolicyTier,
} from "./types.ts";

const SECURITY_BLOCKING_VERDICTS: ReadonlySet<string> = new Set(["fail", "hold", "escalate"]);
const SAFE_EXTERNAL_DOC_RE =
  /^(?:docs\/(?!conventions\/|contracts\/|review\/).+|README(?:[._-][A-Za-z0-9._-]+)?|CHANGELOG(?:[._-][A-Za-z0-9._-]+)?)\.(?:md|mdx|txt)$/iu;

function isSafeExternalDocPath(filename: string): boolean {
  if (filename.includes("..") || filename.includes("\\") || filename.startsWith("/")) return false;
  return SAFE_EXTERNAL_DOC_RE.test(filename);
}

function isSafeExternalDocFile(file: {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
  readonly status?: string | null | undefined;
}): boolean {
  if (!isSafeExternalDocPath(file.filename)) return false;
  if (/^C/iu.test((file.status ?? "").trim())) return true;
  if (file.oldFilename && !isSafeExternalDocPath(file.oldFilename)) return false;
  if (file.previousFilename && !isSafeExternalDocPath(file.previousFilename)) return false;
  return true;
}

function hasVerifiedCleanPass(
  verdict: string | undefined,
  findingsCount: number | null | undefined,
): boolean {
  return verdict === "pass" && typeof findingsCount === "number" && findingsCount === 0;
}

function collectVerifiedPassHoldReasons(
  input: EvaluateMergeRiskPolicyInput,
  actorLevel: ActorTrustLevel,
  radius: BlastRadius,
): readonly string[] {
  const reasons: string[] = [];
  if (!hasVerifiedCleanPass(input.securityVerdict, input.securityFindingsCount)) {
    reasons.push(
      `security-review did not pass with 0 findings on ${radius} path(s) (verdict=${input.securityVerdict ?? "missing"}, findings=${String(input.securityFindingsCount ?? "unknown")})`,
    );
  }
  if (
    actorLevel === "verified-dependabot" &&
    !hasVerifiedCleanPass(input.codeVerdict, input.codeFindingsCount)
  ) {
    reasons.push(
      `code-review did not pass with 0 findings for review-tier Dependabot PR on ${radius} path(s) (verdict=${input.codeVerdict ?? "missing"}, findings=${String(input.codeFindingsCount ?? "unknown")})`,
    );
  }
  return reasons;
}

function collectSecurityHoldReasons(
  input: EvaluateMergeRiskPolicyInput,
  actorLevel: ActorTrustLevel,
  radius: BlastRadius,
): readonly string[] {
  const reasons: string[] = [];
  const isLocalInfraOnlyFailure =
    input.securityVerdict === "fail" &&
    Boolean(input.securityReviewInfraFailed) &&
    radius === "reversible-local";
  if (
    input.securityVerdict &&
    SECURITY_BLOCKING_VERDICTS.has(input.securityVerdict) &&
    !isLocalInfraOnlyFailure
  ) {
    reasons.push(`security-review verdict '${input.securityVerdict}' requires human resolution`);
  }
  const isDependabotAutoSkip =
    actorLevel === "verified-dependabot" && Boolean(input.dependabotAutoSkip);
  if (
    input.config?.requireVerifiedSecurityPass &&
    radius !== "reversible-local" &&
    !isDependabotAutoSkip
  ) {
    return [...reasons, ...collectVerifiedPassHoldReasons(input, actorLevel, radius)];
  }
  const requireZeroSecWarnings = input.config?.requireZeroSecurityWarningsForDigest ?? true;
  const hasSecWarnings =
    typeof input.securityFindingsCount === "number" && input.securityFindingsCount > 0;
  if (
    requireZeroSecWarnings &&
    hasSecWarnings &&
    (radius === "reversible-ci" || radius === "trust-root-control-plane")
  ) {
    reasons.push(
      `security-review reported ${input.securityFindingsCount} finding(s) on ${radius} path(s)`,
    );
  }
  return reasons;
}

function collectDimensionHoldReasons(params: {
  readonly input: EvaluateMergeRiskPolicyInput;
  readonly actorLevel: ActorTrustLevel;
  readonly direction: ChangeDirection;
  readonly radius: BlastRadius;
}): readonly string[] {
  const reasons: string[] = [];
  const { input, actorLevel, direction, radius } = params;

  if (actorLevel === "untrusted-external") {
    const touchesCodeOrConfig =
      input.files.length === 0 || input.files.some((file) => !isSafeExternalDocFile(file));
    if (touchesCodeOrConfig) {
      reasons.push("untrusted-external actor modifies non-doc/test repository paths");
    }
  }
  if (direction === "permission-widening" || direction === "control-weakening") {
    reasons.push(`${direction} change on ${radius} path(s)`);
  }
  if (direction === "unknown" && radius !== "reversible-local") {
    reasons.push(`unknown change direction on ${radius} path(s)`);
  }
  if (radius === "irreversible-live-prod") {
    reasons.push("touches irreversible live-prod/IaC path(s)");
  }
  const holdOwnerCost = input.config?.holdOwnerCostIncrease ?? true;
  if (direction === "cost-increasing" && (actorLevel !== "trusted-owner" || holdOwnerCost)) {
    reasons.push("cost-increasing infrastructure or schedule change");
  }
  return reasons;
}

function collectSemanticHoldReasons(input: EvaluateMergeRiskPolicyInput): readonly string[] {
  const sc = input.semanticClassifierOutcome;
  if (sc?.mode !== "enforcing" || !sc.humanReviewRequired) return [];
  return [`enforcing semantic-classifier held (${sc.axis}): ${sc.reason}`];
}

function evaluateHardHoldReasons(params: {
  readonly input: EvaluateMergeRiskPolicyInput;
  readonly actorLevel: ActorTrustLevel;
  readonly direction: ChangeDirection;
  readonly radius: BlastRadius;
}): readonly string[] {
  const reasons: string[] = [];
  if (
    params.input.filesTruncated ||
    params.input.commitsTruncated ||
    params.input.deterministicAssessment?.truncated
  ) {
    reasons.push("PR metadata truncated; fail-closed requires human review");
  }
  reasons.push(...collectDimensionHoldReasons(params));
  reasons.push(...collectSemanticHoldReasons(params.input));
  reasons.push(...collectSecurityHoldReasons(params.input, params.actorLevel, params.radius));
  return Object.freeze(reasons);
}

function resolveBoundOwnerRelease(
  input: EvaluateMergeRiskPolicyInput,
): ReturnType<typeof verifyOwnerReleaseReceipt> | undefined {
  if (input.ownerRelease === undefined) return undefined;
  const currentHeadSha =
    typeof input.headSha === "string" ? input.headSha.trim().toLowerCase() : "";
  const releaseExpectedSha =
    typeof input.ownerRelease.expectedHeadSha === "string"
      ? input.ownerRelease.expectedHeadSha.trim().toLowerCase()
      : "";
  if (releaseExpectedSha !== "" && currentHeadSha !== "" && releaseExpectedSha !== currentHeadSha) {
    return Object.freeze({
      valid: false,
      reason: `owner release expectedHeadSha (${releaseExpectedSha.slice(0, 7)}) does not match current headSha (${currentHeadSha.slice(0, 7)})`,
    });
  }
  return verifyOwnerReleaseReceipt({
    ...input.ownerRelease,
    expectedHeadSha: currentHeadSha,
    policy: input.ownerRelease.policy ?? input.config?.ownerRelease,
  });
}

function isAutoAllowedDependabot(params: {
  readonly actorLevel: ActorTrustLevel;
  readonly hardHoldCount: number;
  readonly direction: ChangeDirection;
  readonly radius: BlastRadius;
}): boolean {
  return (
    params.actorLevel === "verified-dependabot" &&
    params.hardHoldCount === 0 &&
    params.direction !== "permission-widening" &&
    params.direction !== "control-weakening" &&
    params.radius !== "irreversible-live-prod" &&
    params.radius !== "trust-root-control-plane"
  );
}

export function evaluateMergeRiskPolicy(
  input: EvaluateMergeRiskPolicyInput,
): MergeRiskPolicyDecision {
  const actorTrust = evaluateActorTrust(input.actor);
  const changeDirection = evaluateChangeDirection({
    files: input.files,
    hunks: input.hunks,
    semanticClassifierOutcome: input.semanticClassifierOutcome,
  });
  const blastRadius = evaluateBlastRadius({
    files: input.files,
    criticalPaths: input.config?.criticalPaths,
    trustRootPaths: input.config?.trustRootPaths,
    digestPaths: input.config?.digestPaths,
  });

  const hardHoldReasons = evaluateHardHoldReasons({
    input,
    actorLevel: actorTrust.level,
    direction: changeDirection.direction,
    radius: blastRadius.radius,
  });

  if (
    isAutoAllowedDependabot({
      actorLevel: actorTrust.level,
      hardHoldCount: hardHoldReasons.length,
      direction: changeDirection.direction,
      radius: blastRadius.radius,
    })
  ) {
    return Object.freeze({
      tier: "allow",
      holdRequired: false,
      digestRequired: false,
      ownerReleaseApplied: false,
      actorTrust,
      changeDirection,
      blastRadius,
      reasons: Object.freeze(["verified Dependabot update with no control weakening"]),
      advisoryNotes: Object.freeze([]),
    });
  }

  const dependabotTrustRootHold =
    actorTrust.level === "verified-dependabot" && blastRadius.radius === "trust-root-control-plane"
      ? ["verified Dependabot touches trust-root-control-plane path(s)"]
      : [];
  const effectiveHoldReasons = Object.freeze([...hardHoldReasons, ...dependabotTrustRootHold]);
  const ownerRelease = resolveBoundOwnerRelease(input);
  const hasHardSecurityFailure = input.securityVerdict === "fail";
  if (effectiveHoldReasons.length > 0) {
    if (ownerRelease?.valid && !hasHardSecurityFailure) {
      return Object.freeze({
        tier: "allow-with-digest",
        holdRequired: false,
        digestRequired: true,
        ownerReleaseApplied: true,
        actorTrust,
        changeDirection,
        blastRadius,
        ownerRelease,
        reasons: effectiveHoldReasons,
        advisoryNotes: Object.freeze([ownerRelease.reason]),
      });
    }

    return Object.freeze({
      tier: "hold-critical",
      holdRequired: true,
      digestRequired: false,
      ownerReleaseApplied: false,
      actorTrust,
      changeDirection,
      blastRadius,
      ...(ownerRelease === undefined ? {} : { ownerRelease }),
      reasons: effectiveHoldReasons,
      advisoryNotes: Object.freeze([]),
    });
  }

  const needsDigest =
    blastRadius.radius === "reversible-ci" || blastRadius.radius === "trust-root-control-plane";
  const tier: RiskPolicyTier = needsDigest ? "allow-with-digest" : "allow";
  const reasons = needsDigest
    ? Object.freeze([
        `${actorTrust.level} ${changeDirection.direction} change on ${blastRadius.radius} routed to async digest`,
      ])
    : Object.freeze([
        `${actorTrust.level} ${changeDirection.direction} change on reversible-local paths`,
      ]);

  return Object.freeze({
    tier,
    holdRequired: false,
    digestRequired: needsDigest,
    ownerReleaseApplied: false,
    actorTrust,
    changeDirection,
    blastRadius,
    ...(ownerRelease === undefined ? {} : { ownerRelease }),
    reasons,
    advisoryNotes: Object.freeze([]),
  });
}
