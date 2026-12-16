/**
 * Pure closed domain vocabularies synchronized 1:1 with canonical v1 JSON schemas.
 * Zero internal dependencies, zero Node builtins, zero I/O.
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
export const CAPABILITY_TIER_RANK: Readonly<Record<CapabilityTier, number>> =
  Object.freeze({ fast: 1, balanced: 2, frontier: 3 });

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

export const LIFECYCLE_EVENT_STATUSES = Object.freeze([
  "queued",
  "preparing",
  "running",
  "validating",
  "completed",
  "failed",
  "handed-off",
  "cancelled",
  "waiting-human",
] as const);
export type LifecycleEventStatus = (typeof LIFECYCLE_EVENT_STATUSES)[number];

export const AGENT_RUN_STATUSES = Object.freeze([
  "pass",
  "fail",
  "skip",
  "hold",
  "error",
  "cancelled",
] as const);
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export const CANONICAL_TRANSCRIPT_KINDS = Object.freeze([
  "session.start",
  "turn.assistant",
  "tool.call",
  "tool.result",
  "rate_limit",
  "error",
  "log",
  "session.result",
] as const);
export type CanonicalTranscriptKind =
  (typeof CANONICAL_TRANSCRIPT_KINDS)[number];

export const AUTONOMY_TIERS = Object.freeze([1, 2, 3] as const);
export type AutonomyTier = (typeof AUTONOMY_TIERS)[number];

export const SHA_PATTERN = /^[0-9a-f]{40}$/iu;
export const KEBAB_CASE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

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
