import { isHardBillingInfraPath, isRoutineDocOrTestPath } from "#shared/kernel/index.ts";

import {
  AUTOMATION_CONFIG_PATH_RE,
  CLOUD_IAC_PATH_RE,
  DEFAULT_HUNK_DIRECTION_RULES,
  DIRECTION_PRECEDENCE,
  type HunkDirectionRule,
  POLICY_OR_SCANNER_PATH_RE,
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
} from "./types.ts";
import {
  hasNetRemovedGateAction,
  hasNetRemovedWorkflowControl,
  hasNewUnpinnedAction,
  isCronFrequencyReduction,
  normalizeYamlQuotes,
} from "./workflow-hunk-checks.ts";

const AUTOMATION_JSON_SAFE_LINE_RE =
  /^\s*(?:[{}[\],]+|"(?:affectedTestCommand|prePrCommand|coveringTestCommand|setupCommand|languages|runner|agentRunner|controlRunner|tokenBrokerRunner|effort|maxTurns|model|cadenceDays|maxOpenIssues|maxProposalsPerRun|labels|draft)"\s*:.*)$/u;
const JSON_KEY_TOKEN_RE = /"(?:[^"\\]|\\.)*"\s*:/gu;

function matchesHunkRule(hunk: DiffHunkSample, rule: HunkDirectionRule): boolean {
  if (!rule.pathPattern.test(hunk.filename)) return false;
  const normalize = WORKFLOW_OR_ACTION_PATH_RE.test(hunk.filename)
    ? normalizeYamlQuotes
    : (line: string) => line;
  if (rule.addedPattern && rule.removedPattern) {
    return (
      hunk.addedLines.some((line) => rule.addedPattern?.test(normalize(line))) &&
      hunk.removedLines.some((line) => rule.removedPattern?.test(normalize(line)))
    );
  }
  if (rule.addedPattern) {
    return hunk.addedLines.some((line) => rule.addedPattern?.test(normalize(line)));
  }
  if (rule.removedPattern) {
    return hunk.removedLines.some((line) => rule.removedPattern?.test(normalize(line)));
  }
  return false;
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

function hasNonAllowlistedAutomationJsonChange(hunk: DiffHunkSample): boolean {
  if (!AUTOMATION_CONFIG_PATH_RE.test(hunk.filename)) return false;
  const changedLines = [...hunk.addedLines, ...hunk.removedLines];
  return changedLines.some((line) => !isSafeAutomationJsonLine(line));
}

function makeSignal(
  rule: HunkDirectionRule,
  filename: string,
  reason = rule.reason,
): ChangeDirectionSignal {
  return Object.freeze({
    ruleId: rule.id,
    direction: rule.direction,
    filename,
    reason,
  });
}

const SPECIAL_WORKFLOW_PREDICATES: Readonly<Record<string, (hunk: DiffHunkSample) => boolean>> =
  Object.freeze({
    "workflow-unpinned-action-added": hasNewUnpinnedAction,
    "workflow-security-gate-removed": hasNetRemovedGateAction,
    "workflow-permissions-or-gate-condition-removed": hasNetRemovedWorkflowControl,
  });

function evaluateSpecialHunkRule(
  hunk: DiffHunkSample,
  rule: HunkDirectionRule,
  cronReduced: boolean,
): ChangeDirectionSignal | null | "default" {
  if (rule.id === "workflow-cron-added" && cronReduced) {
    return Object.freeze({
      ruleId: "workflow-cron-frequency-reduced",
      direction: "control-hardening",
      filename: hunk.filename,
      reason: "workflow reduces scheduled cron frequency",
    });
  }
  const workflowPredicate = SPECIAL_WORKFLOW_PREDICATES[rule.id];
  if (workflowPredicate) {
    return rule.pathPattern.test(hunk.filename) && workflowPredicate(hunk)
      ? makeSignal(rule, hunk.filename)
      : null;
  }
  if (rule.id === "automation-security-or-review-disabled") {
    return hasNonAllowlistedAutomationJsonChange(hunk)
      ? makeSignal(
          rule,
          hunk.filename,
          "automation.json modifies non-allowlisted control or policy settings",
        )
      : null;
  }
  return "default";
}

function collectHunkSignals(hunk: DiffHunkSample): readonly ChangeDirectionSignal[] {
  const found: ChangeDirectionSignal[] = [];
  const cronReduced = isCronFrequencyReduction(hunk);
  for (const rule of DEFAULT_HUNK_DIRECTION_RULES) {
    const special = evaluateSpecialHunkRule(hunk, rule, cronReduced);
    if (special !== "default") {
      if (special !== null) found.push(special);
      continue;
    }
    if (matchesHunkRule(hunk, rule)) {
      found.push(makeSignal(rule, hunk.filename));
    }
  }
  return found;
}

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
    ...(input.hunks ?? []).flatMap(collectHunkSignals),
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
