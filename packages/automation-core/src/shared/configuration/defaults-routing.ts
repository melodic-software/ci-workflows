import type { StageExecutionConfig } from "./types.ts";

export const DEFAULT_PR_PIPELINE_STAGE_ORDER: readonly string[] = Object.freeze(
  ["code-review", "security-review", "spec-verify", "external-reviewers"],
);

const DEFAULT_TRIAGE_EXECUTION: StageExecutionConfig = Object.freeze({
  enabled: true,
  profile: Object.freeze({ capabilityTier: "balanced" }),
  effort: "low",
  maxTurns: 12,
  escalateOn: Object.freeze(["uncertain"]),
  prompt:
    "packages/automation-core/src/capabilities/work-triage/work-triage.md",
  schema:
    "packages/automation-core/src/capabilities/work-triage/work-triage.schema.json",
});

const DEFAULT_SPEC_VERIFY_EXECUTION: StageExecutionConfig = Object.freeze({
  enabled: true,
  profile: Object.freeze({ capabilityTier: "balanced" }),
  effort: "medium",
  mode: "enforcing",
  skipPaths: Object.freeze(["docs/**", "**/*.md"]),
  maxTurns: 20,
  prompt:
    "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
  schema:
    "packages/automation-core/src/capabilities/pull-request-review/spec-verify.schema.json",
});

/**
 * Canonical per-stage default routing table (SSOT across core config and action commands).
 * ZERO `"fast"` defaults; triage explicitly `"balanced"`.
 */
export const DEFAULT_STAGE_ROUTING: Readonly<
  Record<string, StageExecutionConfig>
> = Object.freeze({
  "work-triage": DEFAULT_TRIAGE_EXECUTION,
  "triage-work-item": DEFAULT_TRIAGE_EXECUTION,
  triage: DEFAULT_TRIAGE_EXECUTION,
  exploration: Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "medium",
    maxTurns: 25,
    prompt: "packages/automation-core/src/capabilities/exploration/explore.md",
    schema:
      "packages/automation-core/src/capabilities/exploration/explore.schema.json",
  }),
  research: Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "frontier" }),
    effort: "high",
    maxTurns: 35,
    prompt: "packages/automation-core/src/capabilities/research/research.md",
    schema:
      "packages/automation-core/src/capabilities/research/research.schema.json",
  }),
  "work-implementation": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "frontier" }),
    effort: "high",
    escalationEffort: "xhigh",
    escalateOn: Object.freeze(["deterministic-failure"]),
    maxTurns: 50,
    prePushSimplify: true,
    prompt:
      "packages/automation-core/src/capabilities/work-implementation/implement.md",
    schema:
      "packages/automation-core/src/capabilities/work-implementation/implement.schema.json",
  }),
  "code-review": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "medium",
    maxTurns: 20,
    mode: "enforcing",
    escalateOn: Object.freeze(["findings"]),
    prompt:
      "packages/automation-core/src/capabilities/pull-request-review/code-review.md",
    schema:
      "packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json",
  }),
  "security-review": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "frontier" }),
    effort: "high",
    maxTurns: 25,
    mode: "enforcing",
    escalateOn: Object.freeze(["findings"]),
    prompt:
      "packages/automation-core/src/capabilities/pull-request-review/security-review.md",
    schema:
      "packages/automation-core/src/capabilities/pull-request-review/security-review.schema.json",
  }),
  "spec-verify": DEFAULT_SPEC_VERIFY_EXECUTION,
  specVerify: DEFAULT_SPEC_VERIFY_EXECUTION,
  "merge-risk-classifier": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "frontier" }),
    effort: "medium",
    maxTurns: 12,
    mode: "advisory",
    prompt:
      "packages/automation-core/src/capabilities/merge-risk-classifier/merge-risk-classifier.md",
    schema:
      "packages/automation-core/src/capabilities/merge-risk-classifier/merge-risk-classifier.schema.json",
  }),
  "pull-request-unblocking": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "medium",
    escalationEffort: "xhigh",
    escalateOn: Object.freeze(["deterministic-failure"]),
    maxTurns: 60,
    prompt:
      "packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.md",
    schema:
      "packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.schema.json",
  }),
  "code-simplification": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "medium",
    maxTurns: 25,
    prompt:
      "packages/automation-core/src/capabilities/code-simplification/simplify.md",
    schema:
      "packages/automation-core/src/capabilities/code-simplification/simplify.schema.json",
  }),
  "code-tidying": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "low",
    maxTurns: 20,
    prompt: "packages/automation-core/src/capabilities/code-tidying/tidy.md",
    schema:
      "packages/automation-core/src/capabilities/code-tidying/tidy.schema.json",
  }),
  "architecture-scanning": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "frontier" }),
    effort: "high",
    maxTurns: 30,
    prompt:
      "packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.md",
    schema:
      "packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.schema.json",
  }),
  "mutation-testing": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "medium",
    maxTurns: 20,
    prompt:
      "packages/automation-core/src/capabilities/mutation-testing/mutation-test.md",
    schema:
      "packages/automation-core/src/capabilities/mutation-testing/mutation-test.schema.json",
  }),
  "telemetry-analysis": Object.freeze({
    enabled: true,
    profile: Object.freeze({ capabilityTier: "balanced" }),
    effort: "low",
    maxTurns: 10,
    prompt: "",
    schema: "",
  }),
});
