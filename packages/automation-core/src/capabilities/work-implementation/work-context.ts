import type { JudgeProvenance, WorkItemId } from "#shared/kernel/index.ts";
import {
  renderStickyCard,
  type StickyCardLink,
} from "#shared/presentation/index.ts";

/** Render a canonical `<!-- automation-work-implementation -->` sticky card. */
export function renderWorkImplementationComment(input: {
  readonly workItemId: WorkItemId;
  readonly outcome: "completed" | "failed" | "blocked";
  readonly slotId: string;
  readonly sha?: string;
  readonly attempt?: number;
  readonly summary: string;
  readonly details?: readonly string[];
  readonly judgeProvenance?: JudgeProvenance;
  readonly links?: readonly StickyCardLink[];
}): string {
  const stickyOutcome =
    input.outcome === "completed"
      ? "pass"
      : input.outcome === "blocked"
        ? "blocked"
        : "fail";

  return renderStickyCard({
    capability: "work-implementation",
    heading: `Implement Work Item - ${input.outcome}`,
    outcome: stickyOutcome,
    ...(input.sha === undefined ? {} : { sha: input.sha }),
    meta: {
      work_item: input.workItemId,
      outcome: input.outcome,
      slot: input.slotId,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    },
    summary: input.summary,
    ...(input.judgeProvenance === undefined
      ? {}
      : { judgeProvenance: input.judgeProvenance }),
    ...(input.links === undefined ? {} : { links: input.links }),
    detailsSummary: "Implementation notes",
    ...(input.details === undefined ? {} : { bulletItems: input.details }),
  });
}
