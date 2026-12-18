import type { StageExecutionConfig } from "./types.ts";

export const DEFAULT_PR_PIPELINE_STAGE_ORDER: readonly string[] = [
  "code-review",
  "security-review",
  "spec-verify",
  "external-reviewers",
];

const DEFAULT_TRIAGE_EXECUTION: StageExecutionConfig = {
  enabled: true,
  profile: { capabilityTier: "balanced" },
  effort: "low",
  maxTurns: 12,
  escalateOn: ["uncertain"],
};

const DEFAULT_SPEC_VERIFY_EXECUTION: StageExecutionConfig = {
  enabled: true,
  profile: { capabilityTier: "balanced" },
  effort: "medium",
  mode: "enforcing",
  skipPaths: ["docs/**", "**/*.md"],
  maxTurns: 20,
};

/**
 * Default per-stage routing profiles (ZERO `"fast"` defaults; triage explicitly `"balanced"`).
 */
export const DEFAULT_STAGE_ROUTING: Readonly<
  Record<string, StageExecutionConfig>
> = {
  "work-triage": DEFAULT_TRIAGE_EXECUTION,
  "triage-work-item": DEFAULT_TRIAGE_EXECUTION,
  triage: DEFAULT_TRIAGE_EXECUTION,
  exploration: {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 25,
  },
  research: {
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 35,
  },
  "work-implementation": {
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 50,
    escalateOn: ["findings"],
    prePushSimplify: true,
  },
  "code-review": {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 20,
    mode: "enforcing",
    escalateOn: ["findings"],
  },
  "security-review": {
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 25,
    mode: "enforcing",
    escalateOn: ["findings"],
  },
  "spec-verify": DEFAULT_SPEC_VERIFY_EXECUTION,
  specVerify: DEFAULT_SPEC_VERIFY_EXECUTION,
  "pull-request-unblocking": {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 60,
    escalateOn: ["findings"],
  },
  "code-simplification": {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 25,
  },
  "code-tidying": {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "low",
    maxTurns: 20,
  },
  "architecture-scanning": {
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 30,
  },
  "mutation-testing": {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 20,
  },
  "telemetry-analysis": {
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "low",
    maxTurns: 10,
  },
};
