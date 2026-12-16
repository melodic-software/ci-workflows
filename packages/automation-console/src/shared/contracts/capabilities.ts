/**
 * Pure capability and stage metadata registry with work-type inference.
 * Zero Node builtins, zero I/O.
 */

import {
  type AllowedEffect,
  type AutonomyTier,
  type CapabilityTier,
  WORK_TYPES,
  type WorkType,
} from "./vocabularies.ts";

export const CAPABILITY_IDS = Object.freeze([
  "repository-checks",
  "work-triage",
  "exploration",
  "research",
  "work-implementation",
  "pull-request-review",
  "diff-partitioning",
  "pull-request-unblocking",
  "pull-request-merging",
  "work-admission",
  "code-simplification",
  "code-tidying",
  "architecture-scanning",
  "mutation-testing",
  "telemetry-analysis",
] as const);
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

export const STAGE_IDS = Object.freeze([
  ...CAPABILITY_IDS,
  "code-review",
  "security-review",
  "spec-verify",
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

const cap = (metadata: CapabilityMetadata): Readonly<CapabilityMetadata> =>
  Object.freeze({
    ...metadata,
    allowedEffects: Object.freeze([...metadata.allowedEffects]),
  });

const IMPL_EFFECTS: readonly AllowedEffect[] = [
  "read-only",
  "comment",
  "label",
  "issue-write",
  "branch-push",
  "pull-request-write",
];
const REVIEW_EFFECTS: readonly AllowedEffect[] = [
  "read-only",
  "comment",
  "label",
  "issue-write",
  "pull-request-write",
];
const ISSUE_EFFECTS: readonly AllowedEffect[] = [
  "read-only",
  "comment",
  "label",
  "issue-write",
];
const UNBLOCK_EFFECTS: readonly AllowedEffect[] = [
  "read-only",
  "comment",
  "label",
  "branch-push",
  "pull-request-write",
];
const REFINE_EFFECTS: readonly AllowedEffect[] = [
  "read-only",
  "comment",
  "branch-push",
  "pull-request-write",
];

export const CAPABILITY_METADATA: Readonly<
  Record<CapabilityId, CapabilityMetadata>
> = Object.freeze({
  "repository-checks": cap({
    id: "repository-checks",
    workflowFile: "run-checks.yml",
    workType: null,
    defaultCapabilityTier: null,
    defaultAutonomyTier: 1,
    allowedEffects: ["read-only"],
    usesAgentInference: false,
    requiresSplitRunners: false,
  }),
  "work-triage": cap({
    id: "work-triage",
    workflowFile: "triage-work-item.yml",
    workType: "triage",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: ISSUE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  exploration: cap({
    id: "exploration",
    workflowFile: "explore.yml",
    workType: "exploration",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: ISSUE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  research: cap({
    id: "research",
    workflowFile: "research.yml",
    workType: "research",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: ISSUE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "work-implementation": cap({
    id: "work-implementation",
    workflowFile: "implement-work-item.yml",
    workType: "coding",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: IMPL_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "pull-request-review": cap({
    id: "pull-request-review",
    workflowFile: "review-pull-request.yml",
    workType: "review",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: REVIEW_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "diff-partitioning": cap({
    id: "diff-partitioning",
    workflowFile: null,
    workType: null,
    defaultCapabilityTier: null,
    defaultAutonomyTier: 1,
    allowedEffects: ["read-only"],
    usesAgentInference: false,
    requiresSplitRunners: false,
  }),
  "pull-request-unblocking": cap({
    id: "pull-request-unblocking",
    workflowFile: "unblock-pull-request.yml",
    workType: "coding",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: UNBLOCK_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "pull-request-merging": cap({
    id: "pull-request-merging",
    workflowFile: "merge-pull-request.yml",
    workType: null,
    defaultCapabilityTier: null,
    defaultAutonomyTier: 1,
    allowedEffects: ["read-only", "merge-queue"],
    usesAgentInference: false,
    requiresSplitRunners: false,
  }),
  "work-admission": cap({
    id: "work-admission",
    workflowFile: "admit-work-items.yml",
    workType: null,
    defaultCapabilityTier: null,
    defaultAutonomyTier: 1,
    allowedEffects: ["read-only", "label", "issue-write"],
    usesAgentInference: false,
    requiresSplitRunners: false,
  }),
  "code-simplification": cap({
    id: "code-simplification",
    workflowFile: "simplify-code.yml",
    workType: "simplification",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: REFINE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "code-tidying": cap({
    id: "code-tidying",
    workflowFile: "tidy-code.yml",
    workType: "tidying",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: REFINE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "architecture-scanning": cap({
    id: "architecture-scanning",
    workflowFile: "scan-architecture.yml",
    workType: "architecture",
    defaultCapabilityTier: "frontier",
    defaultAutonomyTier: 2,
    allowedEffects: ISSUE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "mutation-testing": cap({
    id: "mutation-testing",
    workflowFile: "run-mutation-tests.yml",
    workType: "mutation-testing",
    defaultCapabilityTier: "balanced",
    defaultAutonomyTier: 1,
    allowedEffects: ISSUE_EFFECTS,
    usesAgentInference: true,
    requiresSplitRunners: true,
  }),
  "telemetry-analysis": cap({
    id: "telemetry-analysis",
    workflowFile: "analyze-telemetry.yml",
    workType: null,
    defaultCapabilityTier: null,
    defaultAutonomyTier: 1,
    allowedEffects: ["read-only", "comment", "issue-write"],
    usesAgentInference: false,
    requiresSplitRunners: false,
  }),
});

const CAPABILITY_SET = new Set<string>(CAPABILITY_IDS);
const STAGE_SET = new Set<string>(STAGE_IDS);
const JUDGED_STAGE_SET = new Set<string>(JUDGED_STAGE_IDS);

export function isCapabilityId(value: string): value is CapabilityId {
  return CAPABILITY_SET.has(value);
}

export function isStageId(value: string): value is StageId {
  return STAGE_SET.has(value);
}

export function isJudgedStageId(value: string): value is JudgedStageId {
  return JUDGED_STAGE_SET.has(value);
}

const STAGE_WORK_TYPE_ALIASES: Readonly<Record<string, WorkType>> =
  Object.freeze({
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
