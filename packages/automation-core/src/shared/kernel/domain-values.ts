/**
 * Pure closed domain vocabularies synchronized 1:1 with `standards/schemas/v1/domain-enums.schema.json`,
 * `standards/components/configuration-switches/switches.json`, and `schemas/v1/*.schema.json`.
 * Zero Node builtins, zero I/O.
 */

export const HARNESS_IDS = Object.freeze([
  "claude-code",
  "codex-cli",
  "gemini-cli",
  "opencode",
  "openai-compatible-http",
] as const);
export type HarnessId = (typeof HARNESS_IDS)[number];

export const PROVIDER_IDS = Object.freeze([
  "anthropic",
  "openai",
  "google",
  "ollama",
  "vllm",
  "openai-compatible",
  "custom-command",
] as const);
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const CAPABILITY_TIERS = Object.freeze([
  "frontier",
  "balanced",
  "fast",
] as const);
export type CapabilityTier = (typeof CAPABILITY_TIERS)[number];
export const DEFAULT_CAPABILITY_TIER: Exclude<CapabilityTier, "fast"> =
  "balanced";

export const EFFORT_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export const WORK_TYPES = Object.freeze([
  "coding",
  "security",
  "review",
  "triage",
  "exploration",
  "research",
  "architecture",
  "mutation-testing",
  "simplification",
  "tidying",
  "telemetry",
  "knowledge-work",
] as const);
export type WorkType = (typeof WORK_TYPES)[number];

export const REMEDIATION_KINDS = Object.freeze([
  "deterministic-check",
  "regression-test",
  "harness-fix",
  "skill-edit",
  "human-policy",
] as const);
export type RemediationKind = (typeof REMEDIATION_KINDS)[number];

export const AUTH_MODES = Object.freeze([
  "oauth-secret",
  "local-session",
  "metered-api-key",
  "self-hosted-none",
] as const);
export type AuthMode = (typeof AUTH_MODES)[number];

export const SECRET_PROVIDERS = Object.freeze([
  "oidc-token-broker",
  "vault-exec",
  "custom-command",
  "env",
] as const);
export type SecretProvider = (typeof SECRET_PROVIDERS)[number];

export const ALLOWED_EFFECTS = Object.freeze([
  "read-only",
  "comment",
  "label",
  "issue-write",
  "branch-push",
  "pull-request-write",
  "merge-queue",
] as const);
export type AllowedEffect = (typeof ALLOWED_EFFECTS)[number];

export const STOP_REASONS = Object.freeze([
  "completed",
  "max-turns",
  "timeout",
  "budget-exhausted",
  "rate-limited",
  "auth-failed",
  "policy-blocked",
  "schema-invalid",
  "tool-error",
  "cancelled",
  "unknown-error",
] as const);
export type StopReason = (typeof STOP_REASONS)[number];

export const SCOPES = Object.freeze(["organization", "repository"] as const);
export type SwitchScope = (typeof SCOPES)[number];

export const POLARITIES = Object.freeze(["enabled", "disabled"] as const);
export type SwitchPolarity = (typeof POLARITIES)[number];

export const UNSET_STATES = Object.freeze(["enabled", "disabled"] as const);
export type SwitchUnsetState = (typeof UNSET_STATES)[number];

export const SWITCH_KINDS = Object.freeze([
  "safety-brake",
  "cost-gate",
  "capability-opt-in",
  "stage-opt-out",
  "circuit-breaker",
] as const);
export type SwitchKind = (typeof SWITCH_KINDS)[number];

export const FAILURE_CLASSES = Object.freeze([
  "auth",
  "credit-stop",
  "credential-stop",
  "rate-limit",
  "overloaded",
  "max-turns",
  "timeout",
  "install-failed",
  "no-execution",
  "sandbox-unavailable",
  "skipped-validation",
  "incomplete",
  "review-unposted",
  "shell-failed",
  "no-credential",
  "no-outcome",
  "policy-denied",
  "infra",
  "schema-invalid",
  "other",
] as const);
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export const ROUTING_ENFORCEMENTS = Object.freeze([
  "catalog-enforced",
  "stage-override",
  "fallback-degraded",
  "byo-explicit",
] as const);
export type RoutingEnforcement = (typeof ROUTING_ENFORCEMENTS)[number];

export const COST_SOURCES = Object.freeze([
  "cli-reported",
  "catalog-estimated",
  "subscription-included",
  "unknown",
] as const);
export type CostSource = (typeof COST_SOURCES)[number];

export const LIFECYCLE_EVENT_TYPES = Object.freeze([
  "stage.queued",
  "stage.started",
  "stage.progressed",
  "stage.completed",
  "stage.failed",
  "human.action_required",
  "signal.applied",
  "signal.removed",
] as const);
export type LifecycleEventType = (typeof LIFECYCLE_EVENT_TYPES)[number];

export const AUTONOMY_TIERS = Object.freeze([1, 2, 3] as const);
export type AutonomyTier = (typeof AUTONOMY_TIERS)[number];

export const CANONICAL_CAPABILITIES = Object.freeze([
  "read",
  "search",
  "edit",
  "write",
  "shell",
  "web",
] as const);
export type CanonicalCapability = (typeof CANONICAL_CAPABILITIES)[number];

export interface BotActorAccount {
  readonly id: number;
  readonly login: string;
}

export const BOT_ACTORS = Object.freeze({
  DEPENDABOT: Object.freeze({
    id: 49699333,
    login: "dependabot[bot]",
  }) satisfies BotActorAccount,
  WEB_FLOW: Object.freeze({
    id: 19864447,
    login: "web-flow",
  }) satisfies BotActorAccount,
  CODEX_CONNECTOR: Object.freeze({
    id: 199175422,
    login: "chatgpt-codex-connector[bot]",
  }) satisfies BotActorAccount,
});

export const GITHUB_BOT_ACCOUNTS = BOT_ACTORS;
export const DEPENDABOT_USER_ID: number = BOT_ACTORS.DEPENDABOT.id;
export const DEPENDABOT_USER_LOGIN: string = BOT_ACTORS.DEPENDABOT.login;
export const WEB_FLOW_USER_ID: number = BOT_ACTORS.WEB_FLOW.id;
export const WEB_FLOW_USER_LOGIN: string = BOT_ACTORS.WEB_FLOW.login;
export const CODEX_BOT_USER_ID: number = BOT_ACTORS.CODEX_CONNECTOR.id;
export const CODEX_BOT_USER_LOGIN: string = BOT_ACTORS.CODEX_CONNECTOR.login;

export interface ConfigurationSwitchDefinition {
  readonly name: string;
  readonly scope: SwitchScope;
  readonly overrideScopes?: readonly SwitchScope[] | undefined;
  readonly kind: SwitchKind;
  readonly polarity: SwitchPolarity;
  readonly failClosed: boolean;
  readonly unsetState: SwitchUnsetState;
  readonly activationValue: "true";
  readonly legacyAliases?: readonly string[] | undefined;
  readonly invertedLegacyAliases?: readonly string[] | undefined;
}

export const CONFIGURATION_SWITCHES: readonly ConfigurationSwitchDefinition[] =
  Object.freeze([
    Object.freeze({
      name: "AUTOMATION_LANES_ENABLED",
      scope: "organization",
      kind: "safety-brake",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["FACTORY_LANES_ENABLED"]),
    }),
    Object.freeze({
      name: "AUTOMATION_LANES_REPO_ENABLED",
      scope: "repository",
      kind: "safety-brake",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["FACTORY_LANES_REPO_ENABLED"]),
    }),
    Object.freeze({
      name: "METERED_API_KEYS_ENABLED",
      scope: "organization",
      kind: "cost-gate",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
      invertedLegacyAliases: Object.freeze(["CLAUDE_API_KEYS_DISABLED"]),
    }),
    Object.freeze({
      name: "LOCAL_CODEX_RUNNER_ENABLED",
      scope: "repository",
      kind: "capability-opt-in",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    }),
    Object.freeze({
      name: "LOCAL_GEMINI_RUNNER_ENABLED",
      scope: "repository",
      kind: "capability-opt-in",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    }),
    Object.freeze({
      name: "PR_REVIEW_DISABLED",
      scope: "repository",
      overrideScopes: Object.freeze(["organization"] as const),
      kind: "stage-opt-out",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["FACTORY_REVIEW_DISABLED"]),
    }),
    Object.freeze({
      name: "SECURITY_REVIEW_DISABLED",
      scope: "repository",
      overrideScopes: Object.freeze(["organization"] as const),
      kind: "stage-opt-out",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["FACTORY_SECURITY_REVIEW_DISABLED"]),
    }),
    Object.freeze({
      name: "ANTHROPIC_PROVIDER_DISABLED",
      scope: "organization",
      overrideScopes: Object.freeze(["repository"] as const),
      kind: "circuit-breaker",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["CLAUDE_PROVIDER_DISABLED"]),
    }),
    Object.freeze({
      name: "OPENAI_PROVIDER_DISABLED",
      scope: "organization",
      overrideScopes: Object.freeze(["repository"] as const),
      kind: "circuit-breaker",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["CODEX_PROVIDER_DISABLED"]),
    }),
    Object.freeze({
      name: "GOOGLE_PROVIDER_DISABLED",
      scope: "organization",
      overrideScopes: Object.freeze(["repository"] as const),
      kind: "circuit-breaker",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
      legacyAliases: Object.freeze(["GEMINI_PROVIDER_DISABLED"]),
    }),
  ]);

export const SHA_PATTERN = /^[0-9a-f]{40}$/iu;
export const KEBAB_CASE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
export const ISO_DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;
export const BYTES_PER_KB = 1024;

export const CONWIP_DEFAULTS = Object.freeze({
  LOW_WATER: 10,
  HIGH_WATER: 25,
});

export const CHECK_SEVERITIES = Object.freeze({
  ERROR: "error" as const,
  WARNING: "warning" as const,
  INFO: "info" as const,
});
export type CheckSeverity =
  (typeof CHECK_SEVERITIES)[keyof typeof CHECK_SEVERITIES];

export const MERGE_HOLD_LABELS = Object.freeze([
  "needs-human",
  "needs-owner-decision",
  "security: outside-actor",
  "do-not-merge",
  "wip",
] as const);

export const PULL_REQUEST_STATE = Object.freeze({
  OPEN: "OPEN" as const,
  CLOSED: "CLOSED" as const,
  MERGED: "MERGED" as const,
});
export type PullRequestState =
  (typeof PULL_REQUEST_STATE)[keyof typeof PULL_REQUEST_STATE];

export const PR_PIPELINE_STAGES = Object.freeze({
  CODE_REVIEW: "code-review" as const,
  SECURITY_REVIEW: "security-review" as const,
  SPEC_VERIFY: "spec-verify" as const,
  EXTERNAL_REVIEWERS: "external-reviewers" as const,
});

export const DEFAULT_PR_PIPELINE_STAGE_ORDER = Object.freeze([
  PR_PIPELINE_STAGES.CODE_REVIEW,
  PR_PIPELINE_STAGES.SECURITY_REVIEW,
  PR_PIPELINE_STAGES.SPEC_VERIFY,
  PR_PIPELINE_STAGES.EXTERNAL_REVIEWERS,
] as const);
