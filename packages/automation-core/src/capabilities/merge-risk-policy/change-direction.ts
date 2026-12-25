import { isHardBillingInfraPath, isRoutineDocOrTestPath } from "#shared/kernel/index.ts";

import {
  AUTOMATION_CONFIG_PATH_RE,
  CLOUD_IAC_PATH_RE,
  DEFAULT_HUNK_DIRECTION_RULES,
  DIRECTION_PRECEDENCE,
  type HunkDirectionRule,
  POLICY_OR_SCANNER_PATH_RE,
  TOKEN_BROKER_OR_RULESET_PATH_RE,
  UNPINNED_THIRD_PARTY_ACTION_RE,
  VERSION_TAG_REF_RE,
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

function normalizeYamlQuotes(line: string): string {
  return line.replace(/["']/gu, "");
}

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

function isCronFrequencyReduction(hunk: DiffHunkSample): boolean {
  if (!WORKFLOW_PATH_RE.test(hunk.filename)) return false;
  const addedCrons = hunk.addedLines.filter((line) => /^\s*-\s*cron\s*:/iu.test(line));
  const removedCrons = hunk.removedLines.filter((line) => /^\s*-\s*cron\s*:/iu.test(line));
  if (addedCrons.length === 0 || addedCrons.length !== removedCrons.length) return false;
  const hasMonthlyAdded = addedCrons.every((line) =>
    /['"][0-9]+\s+[0-9]+\s+[0-9]+\s+\*\s+\*['"]/u.test(line),
  );
  const hasWeeklyOrDailyRemoved = removedCrons.every((line) =>
    /['"][0-9*/,-]+\s+[0-9*/,-]+\s+\*\s+\*\s+[0-7*/,-]+['"]/u.test(line),
  );
  return hasMonthlyAdded && hasWeeklyOrDailyRemoved;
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

function isExemptUnpinnedRefTransition(
  removedRefs: Map<string, number> | undefined,
  addedRef: string,
): boolean {
  if (!removedRefs) return false;
  const exactCount = removedRefs.get(addedRef) ?? 0;
  if (exactCount > 0) {
    removedRefs.set(addedRef, exactCount - 1);
    return true;
  }
  if (!VERSION_TAG_REF_RE.test(addedRef)) return false;
  for (const [removedRef, count] of removedRefs.entries()) {
    if (count > 0 && VERSION_TAG_REF_RE.test(removedRef)) {
      removedRefs.set(removedRef, count - 1);
      return true;
    }
  }
  return false;
}

function hasNewUnpinnedAction(hunk: DiffHunkSample): boolean {
  const removedRefsByAction = new Map<string, Map<string, number>>();
  for (const line of hunk.removedLines) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (match?.[1] && match[3]) {
      const action = match[1].toLowerCase();
      const ref = match[3];
      const refs = removedRefsByAction.get(action) ?? new Map<string, number>();
      refs.set(ref, (refs.get(ref) ?? 0) + 1);
      removedRefsByAction.set(action, refs);
    }
  }
  for (const line of hunk.addedLines) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (match?.[1] && match[3]) {
      const action = match[1].toLowerCase();
      if (!isExemptUnpinnedRefTransition(removedRefsByAction.get(action), match[3])) {
        return true;
      }
    }
  }
  return false;
}

const PERMISSIONS_LINE_RE = /^\s*(?:-\s*)?permissions\s*:/iu;
const IF_CONDITION_LINE_RE = /^\s*(?:-\s*)?if\s*:/iu;
const AUTOMATION_JSON_SAFE_LINE_RE =
  /^\s*(?:[{}[\],]+|"(?:affectedTestCommand|prePrCommand|coveringTestCommand|setupCommand|languages|runner|agentRunner|controlRunner|tokenBrokerRunner|effort|maxTurns|model|cadenceDays|maxOpenIssues|maxProposalsPerRun|labels|draft)"\s*:.*)$/u;

function hasNetRemovedWorkflowControl(hunk: DiffHunkSample): boolean {
  const countMatches = (lines: readonly string[], re: RegExp): number =>
    lines.filter((line) => re.test(normalizeYamlQuotes(line))).length;
  const removedPerms = countMatches(hunk.removedLines, PERMISSIONS_LINE_RE);
  const addedPerms = countMatches(hunk.addedLines, PERMISSIONS_LINE_RE);
  if (removedPerms > addedPerms) return true;
  const removedIfs = countMatches(hunk.removedLines, IF_CONDITION_LINE_RE);
  const addedIfs = countMatches(hunk.addedLines, IF_CONDITION_LINE_RE);
  return removedIfs > addedIfs;
}

const JSON_KEY_TOKEN_RE = /"(?:[^"\\]|\\.)*"\s*:/gu;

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
  if (rule.id === "workflow-unpinned-action-added") {
    return rule.pathPattern.test(hunk.filename) && hasNewUnpinnedAction(hunk)
      ? Object.freeze({
          ruleId: rule.id,
          direction: rule.direction,
          filename: hunk.filename,
          reason: rule.reason,
        })
      : null;
  }
  if (rule.id === "workflow-permissions-or-gate-condition-removed") {
    return rule.pathPattern.test(hunk.filename) && hasNetRemovedWorkflowControl(hunk)
      ? Object.freeze({
          ruleId: rule.id,
          direction: rule.direction,
          filename: hunk.filename,
          reason: rule.reason,
        })
      : null;
  }
  if (rule.id === "automation-security-or-review-disabled") {
    return hasNonAllowlistedAutomationJsonChange(hunk)
      ? Object.freeze({
          ruleId: rule.id,
          direction: rule.direction,
          filename: hunk.filename,
          reason: "automation.json modifies non-allowlisted control or policy settings",
        })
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
      found.push(
        Object.freeze({
          ruleId: rule.id,
          direction: rule.direction,
          filename: hunk.filename,
          reason: rule.reason,
        }),
      );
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
): readonly ChangeDirectionSignal[] {
  const signals: ChangeDirectionSignal[] = [];
  const status = String(file.status ?? "").trim();
  const isCopy = /^C/iu.test(status);
  const isRename = /^R/iu.test(status);
  const isDelete = /^D/iu.test(status);
  const renameSource = file.oldFilename ?? file.previousFilename ?? undefined;
  const hasRenameChange = Boolean(renameSource && renameSource !== file.filename);
  if ((isRename || isCopy) && hasRenameChange && isPolicyControlOrIacPath(file.filename)) {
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
): readonly ChangeDirectionSignal[] {
  return files.flatMap(collectSingleFileMetadataSignals);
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
    ...collectFileMetadataSignals(input.files),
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
