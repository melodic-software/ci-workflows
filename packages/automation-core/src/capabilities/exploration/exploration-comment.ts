import type { JudgeProvenance, WorkItemId } from "#shared/kernel/index.ts";
import {
  renderStickyCard,
  type StickyCardLink,
} from "#shared/presentation/index.ts";

export interface ExplorationCommentInput {
  readonly workItemId: WorkItemId;
  readonly outcome: "reproduced" | "already-fixed" | "blocked";
  readonly sha?: string;
  readonly summary: string;
  readonly findings?: readonly string[];
  readonly disclosedLimits?: readonly string[];
  readonly judgeProvenance?: JudgeProvenance;
  readonly links?: readonly StickyCardLink[];
}

/** Render a canonical `<!-- automation-exploration -->` sticky work-item comment. */
export function renderExplorationComment(
  input: ExplorationCommentInput,
): string {
  const stickyOutcome = input.outcome === "blocked" ? "blocked" : "pass";
  const bullets = [
    ...(input.findings ?? []),
    ...(input.disclosedLimits ?? []).map(
      (limit) => `Disclosed limit: ${limit}`,
    ),
  ];

  return renderStickyCard({
    capability: "exploration",
    heading: `Explore Repository - ${input.outcome}`,
    outcome: stickyOutcome,
    ...(input.sha === undefined ? {} : { sha: input.sha }),
    meta: {
      work_item: input.workItemId,
      outcome: input.outcome,
    },
    summary: input.summary,
    ...(input.judgeProvenance === undefined
      ? {}
      : { judgeProvenance: input.judgeProvenance }),
    ...(input.links === undefined ? {} : { links: input.links }),
    detailsSummary: "Exploration evidence & limits",
    ...(bullets.length === 0 ? {} : { bulletItems: bullets }),
  });
}
