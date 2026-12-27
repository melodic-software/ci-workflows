import type { ChangeDirection } from "./types.ts";

export interface HunkDirectionRule {
  readonly id: string;
  readonly direction: ChangeDirection;
  readonly pathPattern: RegExp;
  readonly addedPattern?: RegExp | undefined;
  readonly removedPattern?: RegExp | undefined;
  readonly mayMove?: true | undefined;
  readonly reason: string;
}

export const DIRECTION_PRECEDENCE: readonly ChangeDirection[] = Object.freeze([
  "permission-widening",
  "control-weakening",
  "cost-increasing",
  "control-hardening",
  "neutral-or-docs",
]);

export const WORKFLOW_PATH_RE = /^\.github\/workflows\/.+\.ya?ml$/iu;
export const WORKFLOW_OR_ACTION_PATH_RE =
  /^\.github\/(?:workflows\/.+\.ya?ml|actions\/.+\/action\.ya?ml)$/iu;
export const AUTOMATION_CONFIG_PATH_RE = /^(?:\.github\/)?automation\.json$/iu;
export const POLICY_OR_SCANNER_PATH_RE =
  /(?:^|\/)(?:CODEOWNERS|switches\.json|policy\.json|gitleaks[^/]*\.toml|zizmor[^/]*\.ya?ml|policy-defaults\.md|docs\/review\/.+)$/iu;
export const CLOUD_IAC_PATH_RE =
  /\.(?:tf|tfvars|bicep|bicepparam)$|(?:^|\/)Pulumi\.[^/]+\.ya?ml$|(?:^|\/)BrokerStack\.cs$/iu;
export const TOKEN_BROKER_OR_RULESET_PATH_RE =
  /(?:^|\/)(?:lanes-token-broker|OrgRulesets\.cs|org-rulesets\.json|tailscale\/policy\.hujson)/iu;

export const UNPINNED_THIRD_PARTY_ACTION_RE =
  /^\s*-?\s*uses\s*:\s*(?!\$\/|\.\/|docker:\/\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+)@(?!([0-9a-f]{40})\b)(\S+)/iu;
export const SCHEDULE_CHANGED_RULE_ID = "workflow-schedule-changed";
export const CRON_LINE_RE = /\bcron\s*:/iu;
export const VERSION_TAG_REF_RE = /^v?\d+(?:\.\d+)*(?:[-+][A-Za-z0-9._-]+)?$/u;
export const SECURITY_GATE_ACTION_RE =
  /\b(check-trusted-trigger|check-kill-switch|check-merge-kill-switch|mint-lane-token|request-lane-token|delete-lane-token)\b/iu;
export const WORKFLOW_USES_GATE_ACTION_RE =
  /^\s*(?:-\s*)?uses\s*:\s*[^#]*\b(check-trusted-trigger|check-kill-switch|check-merge-kill-switch|mint-lane-token|request-lane-token|delete-lane-token)\b/iu;

export const DEFAULT_HUNK_DIRECTION_RULES: readonly HunkDirectionRule[] = Object.freeze([
  Object.freeze({
    id: "workflow-write-permission-added",
    direction: "permission-widening",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: /\b(?:permissions\s*:\s*write-all|[a-z][a-z-]*\s*:\s*write)\b/iu,
    mayMove: true,
    reason: "workflow adds write or OIDC token permissions",
  }),
  Object.freeze({
    id: "workflow-secrets-inherit-added",
    direction: "permission-widening",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: /^\s*(?:-\s*)?secrets\s*:\s*inherit\b/iu,
    mayMove: true,
    reason: "workflow adds secrets: inherit",
  }),
  Object.freeze({
    id: "workflow-unpinned-docker-action-added",
    direction: "permission-widening",
    pathPattern: WORKFLOW_OR_ACTION_PATH_RE,
    addedPattern: /^\s*(?:-\s*)?uses\s*:\s*docker:\/\/(?!\S+@sha256:[0-9a-f]{64}\b)\S+/iu,
    reason: "workflow or composite action adds a docker:// image without a sha256 digest",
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
    pathPattern: WORKFLOW_OR_ACTION_PATH_RE,
    addedPattern: UNPINNED_THIRD_PARTY_ACTION_RE,
    reason:
      "workflow or composite action adds a third-party action not pinned to a 40-hex commit SHA",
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
    pathPattern: WORKFLOW_OR_ACTION_PATH_RE,
    addedPattern: /^\s*(?:-\s*)?continue-on-error\s*:\s*true\b/iu,
    mayMove: true,
    reason: "workflow or composite action adds continue-on-error: true",
  }),
  Object.freeze({
    id: "workflow-security-gate-removed",
    direction: "control-weakening",
    pathPattern: WORKFLOW_OR_ACTION_PATH_RE,
    removedPattern: SECURITY_GATE_ACTION_RE,
    reason: "workflow or composite action removes a trust, kill-switch, or lane-token gate step",
  }),
  Object.freeze({
    id: "workflow-permissions-or-gate-condition-removed",
    direction: "control-weakening",
    pathPattern: WORKFLOW_OR_ACTION_PATH_RE,
    removedPattern: /^\s*(?:-\s*)?(?:permissions\s*:|if\s*:)/iu,
    reason: "workflow or composite action removes a permissions block or gating if condition",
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
    id: SCHEDULE_CHANGED_RULE_ID,
    direction: "cost-increasing",
    pathPattern: WORKFLOW_PATH_RE,
    addedPattern: CRON_LINE_RE,
    reason:
      "workflow schedules more runs, or a changed schedule that cannot be counted, never runs, or can stop a job",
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
