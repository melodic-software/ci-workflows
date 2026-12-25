import { isHardBillingInfraPath, isRoutineDocOrTestPath } from "#shared/kernel/index.ts";

import type {
  ChangeDirection,
  ChangeDirectionAssessment,
  ChangeDirectionInput,
  ChangeDirectionSignal,
  DiffHunkSample,
} from "./types.ts";

interface HunkDirectionRule {
  readonly id: string;
  readonly direction: ChangeDirection;
  readonly pathPattern: RegExp;
  readonly addedPattern?: RegExp | undefined;
  readonly removedPattern?: RegExp | undefined;
  readonly reason: string;
}

const DIRECTION_PRECEDENCE: readonly ChangeDirection[] = Object.freeze([
  "permission-widening",
  "control-weakening",
  "cost-increasing",
  "control-hardening",
  "neutral-or-docs",
]);

const WORKFLOW_PATH_RE = /^\.github\/workflows\/.+\.ya?ml$/iu;
const WORKFLOW_OR_ACTION_PATH_RE =
  /^\.github\/(?:workflows\/.+\.ya?ml|actions\/.+\/action\.ya?ml)$/iu;
const AUTOMATION_CONFIG_PATH_RE = /^(?:\.github\/)?automation\.json$/iu;
const POLICY_OR_SCANNER_PATH_RE =
  /(?:^|\/)(?:CODEOWNERS|switches\.json|policy\.json|gitleaks[^/]*\.toml|zizmor[^/]*\.ya?ml|policy-defaults\.md|docs\/review\/.+)$/iu;
const CLOUD_IAC_PATH_RE =
  /\.(?:tf|tfvars|bicep|bicepparam)$|(?:^|\/)Pulumi\.[^/]+\.ya?ml$|(?:^|\/)BrokerStack\.cs$/iu;
const TOKEN_BROKER_OR_RULESET_PATH_RE =
  /(?:^|\/)(?:lanes-token-broker|OrgRulesets\.cs|org-rulesets\.json|tailscale\/policy\.hujson)/iu;

const UNPINNED_THIRD_PARTY_ACTION_RE =
  /^\s*-?\s*uses:\s*(?!\$\/|\.\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+)@(?!([0-9a-f]{40})\b)\S+/iu;

const DEFAULT_HUNK_DIRECTION_RULES: readonly HunkDirectionRule[] = Object.freeze([
  Object.freeze({
    id: "workflow-write-permission-added",
    direction: "permission-widening",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: /\b(?:permissions:\s*write-all|[a-z][a-z-]*:\s*write)\b/iu,
    reason: "workflow adds write or OIDC token permissions",
  }),
  Object.freeze({
    id: "workflow-privileged-trigger-added",
    direction: "permission-widening",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern:
      /(?:^\s*(?:-\s*)?(?:pull_request_target|workflow_run)\s*:?|^\s*on\s*:[^\n]*\b(?:pull_request_target|workflow_run)\b)/iu,
    reason: "workflow introduces privileged pull_request_target or workflow_run trigger",
  }),
  Object.freeze({
    id: "workflow-unpinned-action-added",
    direction: "permission-widening",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: UNPINNED_THIRD_PARTY_ACTION_RE,
    reason: "workflow adds a third-party action not pinned to a 40-hex commit SHA",
  }),
  Object.freeze({
    id: "automation-allowed-effects-widened",
    direction: "permission-widening",
    pathPattern: AUTOMATION_CONFIG_PATH_RE,
    addedPattern: /"(?:branch-push|merge-queue|pull-request-write)"/u,
    reason: "automation.json widens allowed write or merge-queue effects",
  }),
  Object.freeze({
    id: "workflow-continue-on-error-added",
    direction: "control-weakening",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: /^\s*continue-on-error:\s*true\b/iu,
    reason: "workflow adds continue-on-error: true",
  }),
  Object.freeze({
    id: "automation-security-or-review-disabled",
    direction: "control-weakening",
    pathPattern: AUTOMATION_CONFIG_PATH_RE,
    addedPattern:
      /"(?:gitleaks|osvScanner|workflowPolicies|failClosedOnSelfEdit)"\s*:\s*false|"(?:mode)"\s*:\s*"(?:off|advisory)"/u,
    reason: "automation.json disables or downgrades a security/review gate",
  }),
  Object.freeze({
    id: "zizmor-persona-loosened-from-pedantic",
    direction: "control-weakening",
    pathPattern: POLICY_OR_SCANNER_PATH_RE,
    removedPattern: /\bpersona\s*:\s*pedantic\b/iu,
    addedPattern: /\bpersona\s*:\s*regular\b/iu,
    reason: "zizmor persona lowered from pedantic to regular",
  }),
  Object.freeze({
    id: "zizmor-persona-loosened-from-auditor",
    direction: "control-weakening",
    pathPattern: POLICY_OR_SCANNER_PATH_RE,
    removedPattern: /\bpersona\s*:\s*auditor\b/iu,
    addedPattern: /\bpersona\s*:\s*(?:pedantic|regular)\b/iu,
    reason: "zizmor persona lowered from auditor",
  }),
  Object.freeze({
    id: "zizmor-persona-tightened-to-auditor",
    direction: "control-hardening",
    pathPattern: POLICY_OR_SCANNER_PATH_RE,
    removedPattern: /\bpersona\s*:\s*(?:regular|pedantic)\b/iu,
    addedPattern: /\bpersona\s*:\s*auditor\b/iu,
    reason: "zizmor persona tightened to auditor",
  }),
  Object.freeze({
    id: "codeowners-entry-removed",
    direction: "control-weakening",
    pathPattern: /(?:^|\/)CODEOWNERS$/iu,
    removedPattern: /^\s*[^#\s].*@\S+/u,
    reason: "CODEOWNERS removes an ownership requirement",
  }),
  Object.freeze({
    id: "trust-root-policy-modified",
    direction: "control-weakening",
    pathPattern: TOKEN_BROKER_OR_RULESET_PATH_RE,
    removedPattern: /\S/u,
    reason: "trust-root token broker, org ruleset, or live ACL policy removes rules",
  }),
  Object.freeze({
    id: "cloud-iac-resource-added",
    direction: "cost-increasing",
    pathPattern: CLOUD_IAC_PATH_RE,
    addedPattern:
      /\bresource\s+(?:"|[A-Za-z_][A-Za-z0-9_]*\s+')|\bnew\s+[A-Z][A-Za-z0-9_.]*\s*\(|\b(?:sku|monthlyBudget|overflow|capacity)\b/iu,
    reason: "IaC or cloud stack adds provisioned resources or capacity/budget settings",
  }),
  Object.freeze({
    id: "workflow-cron-added",
    direction: "cost-increasing",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: /^\s*-\s*cron\s*:/iu,
    reason: "workflow adds a scheduled cron trigger",
  }),
  Object.freeze({
    id: "control-hardening-guard-added",
    direction: "control-hardening",
    pathPattern: /./u,
    addedPattern:
      /(?:^|[^a-z])(?:redact|fail-?closed|deny|forbid|disallow|block|persona\s*:\s*pedantic|permissions:\s*\{\s*\})/iu,
    reason: "diff adds hardening, redaction, or fail-closed guard",
  }),
]);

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

function hasNewUnpinnedAction(hunk: DiffHunkSample): boolean {
  const removedUnpinnedCounts = new Map<string, number>();
  for (const line of hunk.removedLines) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (match?.[1]) {
      const action = match[1].toLowerCase();
      removedUnpinnedCounts.set(action, (removedUnpinnedCounts.get(action) ?? 0) + 1);
    }
  }
  for (const line of hunk.addedLines) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (match?.[1]) {
      const action = match[1].toLowerCase();
      const remaining = removedUnpinnedCounts.get(action) ?? 0;
      if (remaining <= 0) return true;
      removedUnpinnedCounts.set(action, remaining - 1);
    }
  }
  return false;
}

function collectHunkSignals(hunk: DiffHunkSample): readonly ChangeDirectionSignal[] {
  const found: ChangeDirectionSignal[] = [];
  const cronReduced = isCronFrequencyReduction(hunk);
  for (const rule of DEFAULT_HUNK_DIRECTION_RULES) {
    if (rule.id === "workflow-cron-added" && cronReduced) {
      found.push(
        Object.freeze({
          ruleId: "workflow-cron-frequency-reduced",
          direction: "control-hardening",
          filename: hunk.filename,
          reason: "workflow reduces scheduled cron frequency",
        }),
      );
      continue;
    }
    if (rule.id === "workflow-unpinned-action-added") {
      if (WORKFLOW_OR_ACTION_PATH_RE.test(hunk.filename) && hasNewUnpinnedAction(hunk)) {
        found.push(
          Object.freeze({
            ruleId: rule.id,
            direction: rule.direction,
            filename: hunk.filename,
            reason: rule.reason,
          }),
        );
      }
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

function collectFileMetadataSignals(
  files: ChangeDirectionInput["files"],
): readonly ChangeDirectionSignal[] {
  const signals: ChangeDirectionSignal[] = [];
  for (const file of files) {
    const status = String(file.status ?? "").trim();
    const isCopy = /^C/iu.test(status);
    if (isCopy) continue;
    const isDelete = /^D/iu.test(status);
    const renameSource = file.oldFilename ?? file.previousFilename ?? undefined;
    if (
      renameSource &&
      renameSource !== file.filename &&
      isProtectedControlFilePath(renameSource)
    ) {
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
  }
  return signals;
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
