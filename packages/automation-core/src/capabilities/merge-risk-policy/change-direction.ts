import { isHardBillingInfraPath, isRoutineDocOrTestPath } from "#shared/kernel/index.ts";

import { assessScheduleChange } from "./cron-frequency.ts";
import {
  AUTOMATION_CONFIG_PATH_RE,
  CLOUD_IAC_PATH_RE,
  DEFAULT_HUNK_DIRECTION_RULES,
  DIRECTION_PRECEDENCE,
  type HunkDirectionRule,
  POLICY_OR_SCANNER_PATH_RE,
  SCHEDULE_CHANGED_RULE_ID,
  TOKEN_BROKER_OR_RULESET_PATH_RE,
  WORKFLOW_OR_ACTION_PATH_RE,
  WORKFLOW_PATH_RE,
} from "./direction-rules.ts";
import type {
  ChangeDirection,
  ChangeDirectionAssessment,
  ChangeDirectionInput,
  ChangeDirectionSignal,
  DiffHunkSample,
  RepositoryTrustFacts,
} from "./types.ts";
import {
  findMatch,
  findNetRemovedGateAction,
  findNetRemovedWorkflowControl,
  findNewUnpinnedAction,
  type HunkLineMatch,
} from "./workflow-hunk-checks.ts";
import { hasNewMatchingLine } from "./workflow-structure.ts";
import { normalizeYamlQuotes } from "./yaml-lines.ts";

const AUTOMATION_JSON_SAFE_LINE_RE =
  /^\s*(?:[{}[\],]+|"(?:affectedTestCommand|prePrCommand|coveringTestCommand|setupCommand|languages|runner|agentRunner|controlRunner|tokenBrokerRunner|effort|maxTurns|model|cadenceDays|maxOpenIssues|maxProposalsPerRun|labels|draft)"\s*:.*)$/u;
const JSON_KEY_TOKEN_RE = /"(?:[^"\\]|\\.)*"\s*:/gu;

function findHunkRuleMatch(hunk: DiffHunkSample, rule: HunkDirectionRule): HunkLineMatch | null {
  if (!rule.pathPattern.test(hunk.filename)) return null;
  const isWorkflow = WORKFLOW_OR_ACTION_PATH_RE.test(hunk.filename);
  const matcher = (pattern: RegExp) => (line: string) =>
    pattern.test(isWorkflow ? normalizeYamlQuotes(line) : line);
  const { addedPattern, removedPattern } = rule;
  const added = addedPattern && findMatch("added", hunk.addedLines, matcher(addedPattern));
  const removed =
    removedPattern && findMatch("removed", hunk.removedLines, matcher(removedPattern));
  if (addedPattern && removedPattern) return added && removed ? added : null;
  if (!added || !addedPattern) return removed ?? null;
  const { documents } = hunk;
  const hasMoved =
    rule.mayMove && documents && !hasNewMatchingLine(documents, matcher(addedPattern));
  return hasMoved ? null : added;
}

function selectHighestSeverityDirection(
  signals: readonly ChangeDirectionSignal[],
): ChangeDirection {
  for (const candidate of DIRECTION_PRECEDENCE) {
    if (signals.some((signal) => signal.direction === candidate)) {
      return candidate;
    }
  }
  return "neutral-or-docs";
}

function isSafeAutomationJsonLine(line: string): boolean {
  if (line.trim() === "") return true;
  if ((line.match(JSON_KEY_TOKEN_RE)?.length ?? 0) > 1) return false;
  return AUTOMATION_JSON_SAFE_LINE_RE.test(line);
}

function findNonAllowlistedAutomationJsonChange(hunk: DiffHunkSample): HunkLineMatch | null {
  if (!AUTOMATION_CONFIG_PATH_RE.test(hunk.filename)) return null;
  const isUnsafe = (line: string) => !isSafeAutomationJsonLine(line);
  return (
    findMatch("added", hunk.addedLines, isUnsafe) ??
    findMatch("removed", hunk.removedLines, isUnsafe)
  );
}

function makeSignal(
  rule: HunkDirectionRule,
  hunk: DiffHunkSample,
  { side, index }: HunkLineMatch,
  reason = rule.reason,
): ChangeDirectionSignal {
  const isRemovedLine = side === "removed";
  const line = (isRemovedLine ? hunk.removedLineNumbers : hunk.addedLineNumbers)?.[index];
  return Object.freeze({
    ruleId: rule.id,
    direction: rule.direction,
    filename: hunk.filename,
    ...(line === undefined ? {} : { line, isRemovedLine }),
    reason,
  });
}

const SPECIAL_WORKFLOW_CHECKS: Readonly<
  Record<string, (hunk: DiffHunkSample, repository: RepositoryTrustFacts) => HunkLineMatch | null>
> = Object.freeze({
  "workflow-unpinned-action-added": (hunk, repository) =>
    findNewUnpinnedAction(hunk, repository.pinnedFirstPartyActions),
  "workflow-security-gate-removed": findNetRemovedGateAction,
  "workflow-permissions-or-gate-condition-removed": findNetRemovedWorkflowControl,
});

const CRON_REDUCED_RULE: HunkDirectionRule = Object.freeze({
  id: "workflow-cron-frequency-reduced",
  direction: "control-hardening",
  pathPattern: WORKFLOW_PATH_RE,
  reason: "workflow reduces scheduled cron frequency",
});

function evaluateScheduleRule(
  hunk: DiffHunkSample,
  rule: HunkDirectionRule,
): ChangeDirectionSignal | null {
  if (!rule.pathPattern.test(hunk.filename)) return null;
  const change = assessScheduleChange(hunk);
  if (!change) return null;
  return makeSignal(change.effect === "reduced" ? CRON_REDUCED_RULE : rule, hunk, change.match);
}

function evaluateAutomationControlRule(
  hunk: DiffHunkSample,
  rule: HunkDirectionRule,
): ChangeDirectionSignal | null {
  const match = findNonAllowlistedAutomationJsonChange(hunk);
  return (
    match &&
    makeSignal(
      rule,
      hunk,
      match,
      "automation.json modifies non-allowlisted control or policy settings",
    )
  );
}

function evaluateHunkRule(
  hunk: DiffHunkSample,
  rule: HunkDirectionRule,
  repository: RepositoryTrustFacts,
): ChangeDirectionSignal | null {
  if (rule.id === SCHEDULE_CHANGED_RULE_ID) {
    return evaluateScheduleRule(hunk, rule);
  }
  if (rule.id === "automation-security-or-review-disabled") {
    return evaluateAutomationControlRule(hunk, rule);
  }
  const check = SPECIAL_WORKFLOW_CHECKS[rule.id];
  if (!check) {
    const match = findHunkRuleMatch(hunk, rule);
    return match && makeSignal(rule, hunk, match);
  }
  const match = rule.pathPattern.test(hunk.filename) ? check(hunk, repository) : null;
  return match && makeSignal(rule, hunk, match);
}

function collectHunkSignals(
  hunk: DiffHunkSample,
  repository: RepositoryTrustFacts,
): readonly ChangeDirectionSignal[] {
  return DEFAULT_HUNK_DIRECTION_RULES.flatMap(
    (rule) => evaluateHunkRule(hunk, rule, repository) ?? [],
  );
}

export const isWorkflowOrActionPath = (filePath: string): boolean =>
  WORKFLOW_OR_ACTION_PATH_RE.test(filePath);

export function isPolicyControlOrIacPath(filePath: string): boolean {
  return (
    POLICY_OR_SCANNER_PATH_RE.test(filePath) ||
    TOKEN_BROKER_OR_RULESET_PATH_RE.test(filePath) ||
    CLOUD_IAC_PATH_RE.test(filePath) ||
    (!isRoutineDocOrTestPath(filePath) && isHardBillingInfraPath(filePath)) ||
    WORKFLOW_OR_ACTION_PATH_RE.test(filePath) ||
    AUTOMATION_CONFIG_PATH_RE.test(filePath)
  );
}

function isProtectedControlFilePath(filePath: string): boolean {
  return (
    POLICY_OR_SCANNER_PATH_RE.test(filePath) ||
    TOKEN_BROKER_OR_RULESET_PATH_RE.test(filePath) ||
    WORKFLOW_PATH_RE.test(filePath) ||
    AUTOMATION_CONFIG_PATH_RE.test(filePath)
  );
}

function collectSingleFileMetadataSignals(
  file: ChangeDirectionInput["files"][number],
  hunkFilenames: ReadonlySet<string>,
): readonly ChangeDirectionSignal[] {
  const signals: ChangeDirectionSignal[] = [];
  const status = String(file.status ?? "").trim();
  const isCopy = /^C/iu.test(status);
  const isRename = /^R/iu.test(status);
  const isDelete = /^D/iu.test(status);
  const renameSource = file.oldFilename ?? file.previousFilename ?? undefined;
  const hasRenameChange = Boolean(renameSource && renameSource !== file.filename);
  const isUnverifiedControlTransfer =
    !renameSource || !isPolicyControlOrIacPath(renameSource) || !hunkFilenames.has(file.filename);
  if (
    (isRename || isCopy) &&
    hasRenameChange &&
    isPolicyControlOrIacPath(file.filename) &&
    isUnverifiedControlTransfer
  ) {
    signals.push(
      Object.freeze({
        ruleId: "control-file-renamed-in",
        direction: "permission-widening",
        filename: file.filename,
        reason: `file ${isCopy ? "copied" : "renamed"} into control path ${file.filename} from ${renameSource ?? ""}`,
      }),
    );
  }
  if (isCopy) return signals;
  if (hasRenameChange && renameSource && isProtectedControlFilePath(renameSource)) {
    signals.push(
      Object.freeze({
        ruleId: "control-file-renamed-out",
        direction: "control-weakening",
        filename: renameSource,
        reason: `protected control file renamed away from ${renameSource} to ${file.filename}`,
      }),
    );
  } else if (isDelete && isProtectedControlFilePath(file.filename)) {
    signals.push(
      Object.freeze({
        ruleId: "control-file-deleted",
        direction: "control-weakening",
        filename: file.filename,
        reason: `protected control file deleted (${file.filename})`,
      }),
    );
  }
  return signals;
}

function collectFileMetadataSignals(
  files: ChangeDirectionInput["files"],
  hunks: ChangeDirectionInput["hunks"],
): readonly ChangeDirectionSignal[] {
  const hunkFilenames = new Set((hunks ?? []).map((hunk) => hunk.filename));
  return files.flatMap((file) => collectSingleFileMetadataSignals(file, hunkFilenames));
}

function collectSemanticDirectionSignals(
  sc: ChangeDirectionInput["semanticClassifierOutcome"],
): readonly ChangeDirectionSignal[] {
  if (sc?.mode !== "enforcing" || !sc.humanReviewRequired) return [];
  if (sc.axis === "security-critical") {
    return [
      Object.freeze({
        ruleId: "semantic-classifier-security-critical",
        direction: "control-weakening",
        filename: "<semantic-classifier>",
        reason: sc.reason,
      }),
    ];
  }
  if (sc.axis === "cost-risk") {
    return [
      Object.freeze({
        ruleId: "semantic-classifier-cost-risk",
        direction: "cost-increasing",
        filename: "<semantic-classifier>",
        reason: sc.reason,
      }),
    ];
  }
  return [];
}

export function evaluateChangeDirection(input: ChangeDirectionInput): ChangeDirectionAssessment {
  const signals: ChangeDirectionSignal[] = [
    ...collectFileMetadataSignals(input.files, input.hunks),
    ...(input.hunks ?? []).flatMap((hunk) => collectHunkSignals(hunk, input.repository ?? {})),
    ...collectSemanticDirectionSignals(input.semanticClassifierOutcome),
  ];

  if (input.hunks === undefined && input.files.length > 0 && signals.length === 0) {
    return Object.freeze({
      direction: "unknown",
      signals: Object.freeze([]),
      summary: "unknown (diff hunks were not provided for direction analysis)",
    });
  }

  const direction = selectHighestSeverityDirection(signals);
  const summary =
    signals.length > 0
      ? `${direction} (${signals.map((s) => s.ruleId).join(", ")})`
      : "neutral-or-docs (no weakening, widening, or cost-increasing hunks detected)";

  return Object.freeze({
    direction,
    signals: Object.freeze(signals),
    summary,
  });
}
