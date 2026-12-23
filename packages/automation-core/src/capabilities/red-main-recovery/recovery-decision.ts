/**
 * Pure red-`main` recovery decision engine, signed auto-revert PR planner,
 * and cleared demotion issue evaluator. Zero Node builtins, zero I/O.
 */

import type {
  ClearedDemotionResult,
  CulpritMetadata,
  OpenDemotionIssueRef,
  RecoveryDecisionInput,
  RecoveryDecisionResult,
  RedMainRecoveryConfig,
  SignedRevertPlan,
} from "./types.ts";

export const DEFAULT_RED_MAIN_RECOVERY_CONFIG: RedMainRecoveryConfig =
  Object.freeze({
    dryRun: false,
    dailyCap: 3,
    maxCulpritAgeHours: 24,
    remedy: "rollback",
    requireConfirmedRerun: true,
  });

export const POST_MERGE_REVERTED_LABEL = "post-merge: reverted";
export const AUTO_REVERT_LABEL = "auto-revert";
export const BREAK_GLASS_LABEL = "break-glass";

const NO_PUSH_TOKEN_REASON =
  "recovery has no token that can push a revert, so main needs a fix in a new pull request";
const REVERT_COMMIT_RE = /^revert\b|This reverts commit [0-9a-f]{7,40}/iu;
const SUBJECT_PR_SUFFIX_RE = /\s*\(#(\d+)\)$/u;
const SHA40_RE = /^[0-9a-f]{40}$/u;

/** Normalize raw red-main recovery settings onto validated safe defaults. */
export function resolveRedMainRecoveryConfig(
  raw?: Partial<RedMainRecoveryConfig> | null,
): RedMainRecoveryConfig {
  const dailyCap =
    typeof raw?.dailyCap === "number" &&
    Number.isInteger(raw.dailyCap) &&
    raw.dailyCap >= 0 &&
    raw.dailyCap <= 10
      ? raw.dailyCap
      : DEFAULT_RED_MAIN_RECOVERY_CONFIG.dailyCap;
  const maxCulpritAgeHours =
    typeof raw?.maxCulpritAgeHours === "number" &&
    Number.isInteger(raw.maxCulpritAgeHours) &&
    raw.maxCulpritAgeHours >= 1 &&
    raw.maxCulpritAgeHours <= 168
      ? raw.maxCulpritAgeHours
      : DEFAULT_RED_MAIN_RECOVERY_CONFIG.maxCulpritAgeHours;
  const remedy =
    raw?.remedy === "rollback" || raw?.remedy === "fail-forward"
      ? raw.remedy
      : DEFAULT_RED_MAIN_RECOVERY_CONFIG.remedy;

  return Object.freeze({
    dryRun:
      typeof raw?.dryRun === "boolean"
        ? raw.dryRun
        : DEFAULT_RED_MAIN_RECOVERY_CONFIG.dryRun,
    dailyCap,
    maxCulpritAgeHours,
    remedy,
    requireConfirmedRerun:
      typeof raw?.requireConfirmedRerun === "boolean"
        ? raw.requireConfirmedRerun
        : DEFAULT_RED_MAIN_RECOVERY_CONFIG.requireConfirmedRerun,
  });
}

/** Detect whether a commit or PR is itself a revert to prevent revert oscillation loops. */
export function isRevertCommit(
  message: string,
  labels: readonly string[] = [],
): boolean {
  return (
    REVERT_COMMIT_RE.test(message) ||
    labels.some((l) => l.trim().toLowerCase() === AUTO_REVERT_LABEL)
  );
}

/** Build the deterministic HTML marker binding a revert PR or commit to its culprit SHA. */
export function formatRedMainRevertMarker(culpritSha: string): string {
  return `<!-- red-main-revert culprit=${culpritSha.trim().toLowerCase()} -->`;
}

/** Extract the bound culprit SHA from a revert PR/commit body, or `null` when absent. */
export function extractRedMainRevertCulprit(body: string): string | null {
  const match = /<!--\s*red-main-revert\s+culprit=([0-9a-f]{40})\s*-->/iu.exec(
    body,
  );
  return match?.[1]?.toLowerCase() ?? null;
}

function checkEnqueuerTrust(input: RecoveryDecisionInput): string | null {
  const trustedSet = new Set(
    input.trustedEnqueuers
      .map((login) => login.trim().toLowerCase())
      .filter(Boolean),
  );
  if (trustedSet.size === 0) return null;
  const enqueuer = (input.culprit.enqueuerLogin ?? "").trim().toLowerCase();
  if (enqueuer && trustedSet.has(enqueuer)) return null;
  return `culprit enqueuer "${input.culprit.enqueuerLogin || "unknown"}" is not in trusted automation enqueuers`;
}

function checkCulpritAge(input: RecoveryDecisionInput): string | null {
  const ageMs = Date.parse(input.nowIso) - Date.parse(input.culprit.mergedAt);
  const ageHours = ageMs / 3_600_000;
  if (!Number.isFinite(ageHours) || ageHours < 0) {
    return "culprit merge timestamp is unreadable";
  }
  if (ageHours >= input.config.maxCulpritAgeHours) {
    return `culprit merged ${Math.floor(ageHours)}h ago (cap ${input.config.maxCulpritAgeHours}h)`;
  }
  return null;
}

function checkCleanApplicability(
  revertAppliesCleanly: boolean | null | undefined,
): string | null {
  if (revertAppliesCleanly === null) {
    return "clean revert applicability could not be verified";
  }
  if (typeof revertAppliesCleanly === "boolean" && !revertAppliesCleanly) {
    return "revert does not apply cleanly to base branch tip";
  }
  return null;
}

function collectRollbackBlockers(
  input: RecoveryDecisionInput,
  culpritIsRevert: boolean,
): string[] {
  const reasons = [
    input.canPushRevert ? null : NO_PUSH_TOKEN_REASON,
    checkEnqueuerTrust(input),
    checkCulpritAge(input),
    culpritIsRevert ? "culprit commit is itself a revert" : null,
    input.alreadyDecided
      ? "an auto-revert for this culprit was already decided"
      : null,
    input.revertsInLast24h >= input.config.dailyCap
      ? `daily auto-revert cap reached (${input.revertsInLast24h}/${input.config.dailyCap})`
      : null,
    input.platformFaultReason
      ? `suspected platform fault: ${input.platformFaultReason}`
      : null,
    checkCleanApplicability(input.revertAppliesCleanly),
  ];
  return reasons.filter((reason): reason is string => reason !== null);
}

/**
 * Decide whether an attributed red-`main` culprit qualifies for automated signed
 * rollback or should route to fix-forward / human escalation.
 */
export function decideRedMainRecovery(
  input: RecoveryDecisionInput,
): RecoveryDecisionResult {
  if (input.config.remedy === "fail-forward") {
    return Object.freeze({
      decision: "fix-forward",
      reasons: Object.freeze(["configured remedy is fail-forward"]),
    });
  }

  const culpritIsRevert = isRevertCommit(
    input.culprit.message,
    input.culprit.labels,
  );
  const reasons = collectRollbackBlockers(input, culpritIsRevert);
  if (reasons.length === 0) {
    return Object.freeze({
      decision: "auto-revert",
      reasons: Object.freeze([]),
    });
  }

  const needsHuman =
    input.revertsInLast24h >= input.config.dailyCap || culpritIsRevert;
  return Object.freeze({
    decision: needsHuman ? "escalate-human" : "fix-forward",
    reasons: Object.freeze(reasons),
  });
}

function inertSingleLine(text: string, limit = 160): string {
  return text
    .replaceAll("`", "'")
    .replace(/[\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, limit);
}

/** Plan the deterministic branch, signed commit message, labels, and PR body for a rollback. */
export function planSignedRevert(params: {
  readonly culprit: CulpritMetadata;
  readonly failingRunUrl: string;
  readonly failingChecks: readonly string[];
  readonly baseBranch?: string | undefined;
}): SignedRevertPlan {
  const sha = params.culprit.sha.trim().toLowerCase();
  if (!SHA40_RE.test(sha)) {
    throw new Error("culprit.sha must be a 40-hex commit SHA");
  }
  const shortSha = sha.slice(0, 12);
  const firstLine = inertSingleLine(
    params.culprit.message.split("\n")[0] ?? "",
  );
  const subject = firstLine.replace(SUBJECT_PR_SUFFIX_RE, "") || shortSha;
  const prRef = params.culprit.prNumber
    ? `#${params.culprit.prNumber}`
    : `\`${shortSha}\``;
  const checkSummary =
    params.failingChecks.length > 0
      ? params.failingChecks.map((c) => inertSingleLine(c, 80)).join(", ")
      : "confirmed red-main failure";
  const marker = formatRedMainRevertMarker(sha);
  const baseBranch = (params.baseBranch ?? "main").trim() || "main";

  const commitMessage = [
    `revert: ${subject}`,
    "",
    `This reverts commit ${sha}.`,
    "",
    `Failing run: ${params.failingRunUrl}`,
    `Failing checks: ${checkSummary}`,
    marker,
  ].join("\n");

  const prBody = [
    marker,
    "",
    "## Summary",
    "",
    `Automatically reverts ${prRef} (\`${shortSha}\`) to restore \`${baseBranch}\` after confirmed failing run ${params.failingRunUrl}.`,
    "",
    "## Failing Checks",
    "",
    ...(params.failingChecks.length > 0
      ? params.failingChecks
      : ["confirmed red-main failure"]
    ).map((c) => `- \`${inertSingleLine(c, 120)}\``),
    "",
    "## Follow-up",
    "",
    `Label culprit ${prRef} with \`${POST_MERGE_REVERTED_LABEL}\` and reinstate after fixing the regression.`,
  ].join("\n");

  return Object.freeze({
    branchName: `red-main-revert/${shortSha}`,
    culpritSha: sha,
    prTitle: `revert: ${subject}`,
    commitMessage,
    prBody,
    revertPrLabels: Object.freeze([AUTO_REVERT_LABEL, BREAK_GLASS_LABEL]),
    culpritPrLabel: POST_MERGE_REVERTED_LABEL,
    revertMarker: marker,
    reinstateIssueTitle: `Reinstate ${prRef} after red-main revert`,
  });
}

/**
 * Determine which open demotion issues have been cleared by a newer green commit
 * on the default branch.
 */
export function evaluateClearedDemotionIssues(params: {
  readonly openDemotionIssues: readonly OpenDemotionIssueRef[];
  readonly latestGreenSha: string;
  readonly latestGreenAt: string;
  readonly greenAncestorShas: readonly string[];
}): ClearedDemotionResult {
  const greenAtMs = Date.parse(params.latestGreenAt);
  const ancestorSet = new Set(
    [params.latestGreenSha, ...params.greenAncestorShas].map((s) =>
      s.trim().toLowerCase(),
    ),
  );
  const cleared: number[] = [];
  const remaining: number[] = [];

  for (const issue of params.openDemotionIssues) {
    const sha = issue.failingSha.trim().toLowerCase();
    const issueCreatedMs = Date.parse(issue.createdAt);
    const isAncestor = sha !== "" && ancestorSet.has(sha);
    const isOlderThanGreen =
      Number.isFinite(greenAtMs) &&
      Number.isFinite(issueCreatedMs) &&
      greenAtMs >= issueCreatedMs;
    if (isAncestor && isOlderThanGreen) {
      cleared.push(issue.number);
    } else {
      remaining.push(issue.number);
    }
  }

  return Object.freeze({
    clearedIssueNumbers: Object.freeze(cleared),
    remainingIssueNumbers: Object.freeze(remaining),
  });
}
