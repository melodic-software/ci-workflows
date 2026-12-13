import type { JudgeProvenance, WorkItemId } from "#shared/kernel/index.ts";
import {
  renderStickyCard,
  type StickyCardLink,
} from "#shared/presentation/index.ts";

export interface InvestigationCommentInput {
  readonly workItemId: WorkItemId;
  readonly outcome: "ready" | "prototype-ready" | "needs-human" | "failed";
  readonly branchName: string;
  readonly summary: string;
  readonly recommendations?: readonly string[];
  readonly judgeProvenance?: JudgeProvenance;
  readonly links?: readonly StickyCardLink[];
}

/** Render a canonical `<!-- automation-research -->` sticky investigation comment. */
export function renderInvestigationComment(
  input: InvestigationCommentInput,
): string {
  const stickyOutcome =
    input.outcome === "needs-human"
      ? "needs-human"
      : input.outcome === "failed"
        ? "fail"
        : "pass";

  return renderStickyCard({
    capability: "research",
    heading: `Research Problem - ${input.outcome}`,
    outcome: stickyOutcome,
    meta: {
      work_item: input.workItemId,
      outcome: input.outcome,
      branch: input.branchName,
    },
    summary: input.summary,
    ...(input.judgeProvenance === undefined
      ? {}
      : { judgeProvenance: input.judgeProvenance }),
    ...(input.links === undefined ? {} : { links: input.links }),
    detailsSummary: "Investigation findings & branch details",
    ...(input.recommendations === undefined
      ? {}
      : { bulletItems: input.recommendations }),
  });
}
