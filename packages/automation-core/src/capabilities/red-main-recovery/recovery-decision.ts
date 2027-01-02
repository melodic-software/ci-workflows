import { SHA_PATTERN } from "#shared/kernel/index.ts";
import { renderPrText } from "#shared/presentation/index.ts";
import type { PrTextRules } from "#shared/text-rules/index.ts";

import type {
  ClearedDemotionResult,
  CulpritMetadata,
  OpenDemotionIssueRef,
  RecoveryDecisionInput,
  RecoveryDecisionResult,
  RedMainRecoveryConfig,
  SignedRevertPlan,
} from "./types.ts";

export const DEFAULT_RED_MAIN_RECOVERY_CONFIG: RedMainRecoveryConfig = Object.freeze({
  dryRun: false,
  dailyCap: 3,
  maxCulpritAgeHours: 24,
  remedy: "rollback",
  requireConfirmedRerun: true,
});

export const POST_MERGE_REVERTED_LABEL = "post-merge: reverted";
export const BREAK_GLASS_LABEL = "break-glass";

const NO_PUSH_TOKEN_REASON =
  "recovery has no token that can push a revert, so main needs a fix in a new pull request";
const REVERT_COMMIT_RE = /^revert\b|This reverts commit [0-9a-f]{7,40}/iu;
const SUBJECT_PR_SUFFIX_RE = /\s*\(#(\d+)\)$/u;

function integerInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

export function resolveRedMainRecoveryConfig(
  raw?: Partial<RedMainRecoveryConfig> | null,
): RedMainRecoveryConfig {
  const dailyCap = integerInRange(raw?.dailyCap, 0, 10, DEFAULT_RED_MAIN_RECOVERY_CONFIG.dailyCap);
  const maxCulpritAgeHours = integerInRange(
    raw?.maxCulpritAgeHours,
    1,
    168,
    DEFAULT_RED_MAIN_RECOVERY_CONFIG.maxCulpritAgeHours,
  );
  const remedy =
    raw?.remedy === "rollback" || raw?.remedy === "fail-forward"
      ? raw.remedy
      : DEFAULT_RED_MAIN_RECOVERY_CONFIG.remedy;

  return Object.freeze({
    dryRun: typeof raw?.dryRun === "boolean" ? raw.dryRun : DEFAULT_RED_MAIN_RECOVERY_CONFIG.dryRun,
    dailyCap,
    maxCulpritAgeHours,
    remedy,
    requireConfirmedRerun:
      typeof raw?.requireConfirmedRerun === "boolean"
        ? raw.requireConfirmedRerun
        : DEFAULT_RED_MAIN_RECOVERY_CONFIG.requireConfirmedRerun,
  });
}

export function isRevertCommit(message: string): boolean {
  return REVERT_COMMIT_RE.test(message);
}

export function formatRedMainRevertMarker(culpritSha: string): string {
  return `<!-- red-main-revert culprit=${culpritSha.trim().toLowerCase()} -->`;
}

export function extractRedMainRevertCulprit(body: string): string | null {
  const match = /<!--\s*red-main-revert\s+culprit=([0-9a-f]{40})\s*-->/iu.exec(body);
  return match?.[1]?.toLowerCase() ?? null;
}

function checkEnqueuerTrust(input: RecoveryDecisionInput): string | null {
  const trustedSet = new Set(
    input.trustedEnqueuers.map((login) => login.trim().toLowerCase()).filter(Boolean),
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

function checkCleanApplicability(revertAppliesCleanly: boolean | null | undefined): string | null {
  if (revertAppliesCleanly === null) {
    return "clean revert applicability could not be verified";
  }
  if (typeof revertAppliesCleanly === "boolean" && !revertAppliesCleanly) {
    return "revert does not apply cleanly to base branch tip";
  }
  return null;
}

function collectRollbackBlockers(input: RecoveryDecisionInput, culpritIsRevert: boolean): string[] {
  const reasons = [
    input.canPushRevert ? null : NO_PUSH_TOKEN_REASON,
    checkEnqueuerTrust(input),
    checkCulpritAge(input),
    culpritIsRevert ? "culprit commit is itself a revert" : null,
    input.alreadyDecided ? "an auto-revert for this culprit was already decided" : null,
    input.revertsInLast24h >= input.config.dailyCap
      ? `daily auto-revert cap reached (${input.revertsInLast24h}/${input.config.dailyCap})`
      : null,
    input.platformFaultReason ? `suspected platform fault: ${input.platformFaultReason}` : null,
    checkCleanApplicability(input.revertAppliesCleanly),
  ];
  return reasons.filter((reason): reason is string => reason !== null);
}

export function decideRedMainRecovery(input: RecoveryDecisionInput): RecoveryDecisionResult {
  if (input.config.remedy === "fail-forward") {
    return Object.freeze({
      decision: "fix-forward",
      reasons: Object.freeze(["configured remedy is fail-forward"]),
    });
  }

  const culpritIsRevert = isRevertCommit(input.culprit.message);
  const reasons = collectRollbackBlockers(input, culpritIsRevert);
  if (reasons.length === 0) {
    return Object.freeze({ decision: "auto-revert", reasons: Object.freeze([]) });
  }

  const needsHuman = input.revertsInLast24h >= input.config.dailyCap || culpritIsRevert;
  return Object.freeze({
    decision: needsHuman ? "escalate-human" : "fix-forward",
    reasons: Object.freeze(reasons),
  });
}

function inertSingleLine(text: string, limit = 160): string {
  return text.replaceAll("`", "'").replace(/\s+/gu, " ").trim().slice(0, limit);
}

export function planSignedRevert(params: {
  readonly culprit: CulpritMetadata;
  readonly failingRunUrl: string;
  readonly failingChecks: readonly string[];
  readonly baseBranch?: string | undefined;
  readonly textRules: PrTextRules;
}): SignedRevertPlan {
  const sha = params.culprit.sha.trim().toLowerCase();
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("culprit.sha must be a 40-hex commit SHA");
  }
  const shortSha = sha.slice(0, 12);
  const firstLine = inertSingleLine(params.culprit.message.split("\n")[0] ?? "");
  const subject = firstLine.replace(SUBJECT_PR_SUFFIX_RE, "") || shortSha;
  const prRef = params.culprit.prNumber ? `#${params.culprit.prNumber}` : `\`${shortSha}\``;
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

  const failingLines = (
    params.failingChecks.length > 0 ? params.failingChecks : ["confirmed red-main failure"]
  ).map((check) => `- \`${inertSingleLine(check, 120)}\``);
  const prText = renderPrText(
    {
      summary: [
        `Automatically reverts ${prRef} (\`${sha}\`) to restore \`${baseBranch}\` after confirmed failing run ${params.failingRunUrl}. These checks failed:`,
        failingLines.join("\n"),
        `Label culprit ${prRef} with \`${POST_MERGE_REVERTED_LABEL}\` and reinstate it after the regression is corrected.`,
      ].join("\n\n"),
      unverified: ["The revert itself was not tested before this pull request opened."],
    },
    params.textRules,
  );
  const prBody = `${marker}\n\n${prText}`;

  return Object.freeze({
    branchName: `red-main-revert/${shortSha}`,
    culpritSha: sha,
    prTitle: `revert: ${subject}`,
    commitMessage,
    prBody,
    revertPrLabels: Object.freeze([BREAK_GLASS_LABEL]),
    culpritPrLabel: POST_MERGE_REVERTED_LABEL,
    revertMarker: marker,
    reinstateIssueTitle: `Reinstate ${prRef} after red-main revert`,
  });
}

export function evaluateClearedDemotionIssues(params: {
  readonly openDemotionIssues: readonly OpenDemotionIssueRef[];
  readonly latestGreenSha: string;
  readonly latestGreenAt: string;
  readonly greenAncestorShas: readonly string[];
}): ClearedDemotionResult {
  const greenAtMs = Date.parse(params.latestGreenAt);
  const ancestorSet = new Set(
    [params.latestGreenSha, ...params.greenAncestorShas].map((s) => s.trim().toLowerCase()),
  );
  const cleared: number[] = [];
  const remaining: number[] = [];

  for (const issue of params.openDemotionIssues) {
    const sha = issue.failingSha.trim().toLowerCase();
    const issueCreatedMs = Date.parse(issue.createdAt);
    const isAncestor = sha !== "" && ancestorSet.has(sha);
    const isOlderThanGreen =
      Number.isFinite(greenAtMs) && Number.isFinite(issueCreatedMs) && greenAtMs >= issueCreatedMs;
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
