/**
 * Wave 1-2 workflow stem to canonical lifecycle stage and auxiliary eval/maintenance mappings.
 */

export const AUTOMATION_WORKFLOW_MAP: Readonly<
  Record<
    string,
    {
      readonly stage: string;
      readonly lane: string;
      readonly capability: string;
    }
  >
> = Object.freeze({
  "triage-work-item": Object.freeze({
    stage: "intake",
    lane: "work-triage",
    capability: "work-triage",
  }),
  "work-triage": Object.freeze({
    stage: "intake",
    lane: "work-triage",
    capability: "work-triage",
  }),
  explore: Object.freeze({
    stage: "dossier",
    lane: "exploration",
    capability: "exploration",
  }),
  exploration: Object.freeze({
    stage: "dossier",
    lane: "exploration",
    capability: "exploration",
  }),
  research: Object.freeze({
    stage: "dossier",
    lane: "research",
    capability: "research",
  }),
  "implement-work-item": Object.freeze({
    stage: "work",
    lane: "work-implementation",
    capability: "work-implementation",
  }),
  "work-implementation": Object.freeze({
    stage: "work",
    lane: "work-implementation",
    capability: "work-implementation",
  }),
  "review-pull-request": Object.freeze({
    stage: "pr-pipeline",
    lane: "pull-request-review",
    capability: "pull-request-review",
  }),
  "pull-request-review": Object.freeze({
    stage: "pr-pipeline",
    lane: "pull-request-review",
    capability: "pull-request-review",
  }),
  "unblock-pull-request": Object.freeze({
    stage: "unblock",
    lane: "pull-request-unblocking",
    capability: "pull-request-unblocking",
  }),
  "pull-request-unblocking": Object.freeze({
    stage: "unblock",
    lane: "pull-request-unblocking",
    capability: "pull-request-unblocking",
  }),
  "merge-pull-request": Object.freeze({
    stage: "merge",
    lane: "pull-request-merging",
    capability: "pull-request-merging",
  }),
  "pull-request-merging": Object.freeze({
    stage: "merge",
    lane: "pull-request-merging",
    capability: "pull-request-merging",
  }),
  "admit-work-items": Object.freeze({
    stage: "sweep",
    lane: "work-admission",
    capability: "work-admission",
  }),
  "work-admission": Object.freeze({
    stage: "sweep",
    lane: "work-admission",
    capability: "work-admission",
  }),
  "simplify-code": Object.freeze({
    stage: "sweep",
    lane: "code-simplification",
    capability: "code-simplification",
  }),
  "code-simplification": Object.freeze({
    stage: "sweep",
    lane: "code-simplification",
    capability: "code-simplification",
  }),
});

export const AI_WORKFLOW_MAP: Readonly<
  Record<
    string,
    {
      readonly stage: string;
      readonly lane: string;
      readonly capability?: string;
      readonly category: "evals" | "maintenance";
    }
  >
> = Object.freeze({
  "pr-run-plugin-evals": Object.freeze({
    stage: "evals",
    lane: "pr-run-plugin-evals",
    category: "evals" as const,
  }),
  "upstream-apply-changelog": Object.freeze({
    stage: "maintenance",
    lane: "upstream-apply-changelog",
    category: "maintenance" as const,
  }),
  "run-mutation-tests": Object.freeze({
    stage: "maintenance",
    lane: "run-mutation-tests",
    capability: "mutation-testing",
    category: "maintenance" as const,
  }),
  "mutation-testing": Object.freeze({
    stage: "maintenance",
    lane: "run-mutation-tests",
    capability: "mutation-testing",
    category: "maintenance" as const,
  }),
  "tidy-code": Object.freeze({
    stage: "maintenance",
    lane: "tidy-code",
    capability: "code-tidying",
    category: "maintenance" as const,
  }),
  "code-tidying": Object.freeze({
    stage: "maintenance",
    lane: "tidy-code",
    capability: "code-tidying",
    category: "maintenance" as const,
  }),
  "scan-architecture": Object.freeze({
    stage: "maintenance",
    lane: "scan-architecture",
    capability: "architecture-scanning",
    category: "maintenance" as const,
  }),
  "architecture-scanning": Object.freeze({
    stage: "maintenance",
    lane: "scan-architecture",
    capability: "architecture-scanning",
    category: "maintenance" as const,
  }),
  "measure-skill-edit": Object.freeze({
    stage: "maintenance",
    lane: "measure-skill-edit",
    category: "maintenance" as const,
  }),
  "file-demotion-issues": Object.freeze({
    stage: "maintenance",
    lane: "file-demotion-issues",
    category: "maintenance" as const,
  }),
  "analyze-telemetry": Object.freeze({
    stage: "maintenance",
    lane: "analyze-telemetry",
    capability: "telemetry-analysis",
    category: "maintenance" as const,
  }),
});
