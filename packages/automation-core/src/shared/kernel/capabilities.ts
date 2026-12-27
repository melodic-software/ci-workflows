import {
  type AllowedEffect,
  type AutonomyTier,
  type CapabilityTier,
  WORK_TYPES,
  type WorkType,
} from "./domain-values.ts";

export const CAPABILITY_IDS = Object.freeze([
  "repository-checks",
  "work-triage",
  "exploration",
  "research",
  "work-implementation",
  "pull-request-review",
  "merge-risk-classifier",
  "diff-partitioning",
  "pull-request-unblocking",
  "pull-request-merging",
  "work-admission",
  "code-simplification",
  "code-tidying",
  "architecture-scanning",
  "mutation-testing",
  "telemetry-analysis",
  "ad-hoc",
] as const);
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

export const STAGE_IDS = Object.freeze([
  ...CAPABILITY_IDS,
  "code-review",
  "security-review",
  "spec-verify",
  "checks",
  "merge",
  "merge-risk",
] as const);
export type StageId = (typeof STAGE_IDS)[number];

export const JUDGED_STAGE_IDS = Object.freeze([
  "code-review",
  "security-review",
  "spec-verify",
  "work-triage",
  "triage-work-item",
] as const);
export type JudgedStageId = (typeof JUDGED_STAGE_IDS)[number];

export interface CapabilityMetadata {
  readonly id: CapabilityId;
  readonly workflowFile: string | null;
  readonly workType: WorkType | null;
  readonly defaultCapabilityTier: Exclude<CapabilityTier, "fast"> | null;
  readonly defaultAutonomyTier: AutonomyTier;
  readonly allowedEffects: readonly AllowedEffect[];
  readonly usesAgentInference: boolean;
  readonly requiresSplitRunners: boolean;
}

const CAPABILITY_SET = new Set<string>(CAPABILITY_IDS);
const STAGE_SET = new Set<string>(STAGE_IDS);
const JUDGED_STAGE_SET = new Set<string>(JUDGED_STAGE_IDS);

function defineCapability(metadata: CapabilityMetadata): Readonly<CapabilityMetadata> {
  return Object.freeze({
    ...metadata,
    allowedEffects: Object.freeze([...metadata.allowedEffects]),
  });
}

export const CAPABILITY_METADATA: Readonly<Record<CapabilityId, CapabilityMetadata>> =
  Object.freeze({
    "repository-checks": defineCapability({
      id: "repository-checks",
      workflowFile: "run-checks.yml",
      workType: null,
      defaultCapabilityTier: null,
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only"],
      usesAgentInference: false,
      requiresSplitRunners: false,
    }),
    "work-triage": defineCapability({
      id: "work-triage",
      workflowFile: "triage-work-item.yml",
      workType: "triage",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "issue-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    exploration: defineCapability({
      id: "exploration",
      workflowFile: "explore.yml",
      workType: "exploration",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "issue-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    research: defineCapability({
      id: "research",
      workflowFile: "research.yml",
      workType: "research",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "issue-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "work-implementation": defineCapability({
      id: "work-implementation",
      workflowFile: "implement-work-item.yml",
      workType: "coding",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: [
        "read-only",
        "comment",
        "label",
        "issue-write",
        "branch-push",
        "pull-request-write",
      ],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "pull-request-review": defineCapability({
      id: "pull-request-review",
      workflowFile: "review-pull-request.yml",
      workType: "review",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "issue-write", "pull-request-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "merge-risk-classifier": defineCapability({
      id: "merge-risk-classifier",
      workflowFile: "review-pull-request.yml",
      workType: "review",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "diff-partitioning": defineCapability({
      id: "diff-partitioning",
      workflowFile: null,
      workType: null,
      defaultCapabilityTier: null,
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only"],
      usesAgentInference: false,
      requiresSplitRunners: false,
    }),
    "pull-request-unblocking": defineCapability({
      id: "pull-request-unblocking",
      workflowFile: "unblock-pull-request.yml",
      workType: "coding",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "branch-push", "pull-request-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "pull-request-merging": defineCapability({
      id: "pull-request-merging",
      workflowFile: "merge-pull-request.yml",
      workType: null,
      defaultCapabilityTier: null,
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "merge-queue"],
      usesAgentInference: false,
      requiresSplitRunners: false,
    }),
    "work-admission": defineCapability({
      id: "work-admission",
      workflowFile: "admit-work-items.yml",
      workType: null,
      defaultCapabilityTier: null,
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "label", "issue-write"],
      usesAgentInference: false,
      requiresSplitRunners: false,
    }),
    "code-simplification": defineCapability({
      id: "code-simplification",
      workflowFile: "simplify-code.yml",
      workType: "simplification",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "branch-push", "pull-request-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "code-tidying": defineCapability({
      id: "code-tidying",
      workflowFile: "tidy-code.yml",
      workType: "tidying",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "branch-push", "pull-request-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "architecture-scanning": defineCapability({
      id: "architecture-scanning",
      workflowFile: "scan-architecture.yml",
      workType: "architecture",
      defaultCapabilityTier: "strong",
      defaultAutonomyTier: 2,
      allowedEffects: ["read-only", "comment", "label", "issue-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "mutation-testing": defineCapability({
      id: "mutation-testing",
      workflowFile: "run-mutation-tests.yml",
      workType: "mutation-testing",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "issue-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
    "telemetry-analysis": defineCapability({
      id: "telemetry-analysis",
      workflowFile: "analyze-telemetry.yml",
      workType: null,
      defaultCapabilityTier: null,
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "issue-write"],
      usesAgentInference: false,
      requiresSplitRunners: false,
    }),
    "ad-hoc": defineCapability({
      id: "ad-hoc",
      workflowFile: "ad-hoc-agent.yml",
      workType: "coding",
      defaultCapabilityTier: "balanced",
      defaultAutonomyTier: 1,
      allowedEffects: ["read-only", "comment", "label", "branch-push", "pull-request-write"],
      usesAgentInference: true,
      requiresSplitRunners: true,
    }),
  });

export function isCapabilityId(value: string): value is CapabilityId {
  return CAPABILITY_SET.has(value);
}

export function isStageId(value: string): value is StageId {
  return STAGE_SET.has(value);
}

export function isJudgedStageId(value: string): value is JudgedStageId {
  return JUDGED_STAGE_SET.has(value);
}

const STAGE_WORK_TYPE_ALIASES: Readonly<Record<string, WorkType>> = Object.freeze({
  "code-review": "review",
  "security-review": "review",
  "spec-verify": "review",
  "review-pull-request": "review",
  review: "review",
  "triage-work-item": "triage",
  triage: "triage",
  explore: "exploration",
  "run-checks": "knowledge-work",
  checks: "knowledge-work",
  "repository-checks": "knowledge-work",
  "telemetry-analysis": "telemetry",
  telemetry: "telemetry",
  unblock: "coding",
  "ad-hoc-agent": "coding",
});

export function inferWorkTypeForStage(
  stageOrCapability: string,
  explicitWorkType?: string,
  fallback: WorkType = "coding",
): WorkType {
  const explicit = (explicitWorkType ?? "").trim();
  if (explicit) {
    if ((WORK_TYPES as readonly string[]).includes(explicit)) {
      return explicit as WorkType;
    }
    const matched = isCapabilityId(explicit)
      ? CAPABILITY_METADATA[explicit].workType
      : STAGE_WORK_TYPE_ALIASES[explicit];
    if (matched) return matched;
  }
  const key = stageOrCapability.trim();
  if (isCapabilityId(key) && CAPABILITY_METADATA[key].workType !== null) {
    return CAPABILITY_METADATA[key].workType;
  }
  return STAGE_WORK_TYPE_ALIASES[key] ?? fallback;
}

export function getCapabilityMetadata(id: CapabilityId): CapabilityMetadata {
  return CAPABILITY_METADATA[id];
}

const READ_ONLY_EFFECTS: readonly AllowedEffect[] = Object.freeze(["read-only"]);
const AD_HOC_DRAFT_EFFECTS: readonly AllowedEffect[] = Object.freeze([
  "read-only",
  "comment",
  "branch-push",
  "pull-request-write",
]);

const STAGE_AGENT_EFFECTS: Readonly<Record<string, readonly AllowedEffect[]>> = Object.freeze({
  "code-review": READ_ONLY_EFFECTS,
  "security-review": READ_ONLY_EFFECTS,
  "merge-risk-classifier": READ_ONLY_EFFECTS,
  "spec-verify": READ_ONLY_EFFECTS,
  "review-pull-request": READ_ONLY_EFFECTS,
  review: READ_ONLY_EFFECTS,
  "work-triage": READ_ONLY_EFFECTS,
  "triage-work-item": READ_ONLY_EFFECTS,
  triage: READ_ONLY_EFFECTS,
  exploration: READ_ONLY_EFFECTS,
  explore: READ_ONLY_EFFECTS,
  research: READ_ONLY_EFFECTS,
  "architecture-scanning": READ_ONLY_EFFECTS,
  "scan-architecture": READ_ONLY_EFFECTS,
  "mutation-testing": READ_ONLY_EFFECTS,
  "run-mutation-tests": READ_ONLY_EFFECTS,
  "repository-checks": READ_ONLY_EFFECTS,
  "run-checks": READ_ONLY_EFFECTS,
  checks: READ_ONLY_EFFECTS,
  "work-implementation": CAPABILITY_METADATA["work-implementation"].allowedEffects,
  "implement-work-item": CAPABILITY_METADATA["work-implementation"].allowedEffects,
  work: CAPABILITY_METADATA["work-implementation"].allowedEffects,
  "resolve-issue": CAPABILITY_METADATA["work-implementation"].allowedEffects,
  "pull-request-unblocking": CAPABILITY_METADATA["pull-request-unblocking"].allowedEffects,
  "unblock-pull-request": CAPABILITY_METADATA["pull-request-unblocking"].allowedEffects,
  unblock: CAPABILITY_METADATA["pull-request-unblocking"].allowedEffects,
  "code-simplification": CAPABILITY_METADATA["code-simplification"].allowedEffects,
  "simplify-code": CAPABILITY_METADATA["code-simplification"].allowedEffects,
  simplify: CAPABILITY_METADATA["code-simplification"].allowedEffects,
  "code-tidying": CAPABILITY_METADATA["code-tidying"].allowedEffects,
  "tidy-code": CAPABILITY_METADATA["code-tidying"].allowedEffects,
  tidy: CAPABILITY_METADATA["code-tidying"].allowedEffects,
  "ad-hoc": READ_ONLY_EFFECTS,
  "ad-hoc-agent": READ_ONLY_EFFECTS,
  "ad-hoc-draft": AD_HOC_DRAFT_EFFECTS,
  "ad-hoc-pr": AD_HOC_DRAFT_EFFECTS,
});

export function inferAgentEffectsForStage(stageOrCapability: string): readonly AllowedEffect[] {
  const key = stageOrCapability.trim().toLowerCase();
  return STAGE_AGENT_EFFECTS[key] ?? READ_ONLY_EFFECTS;
}
