import type { JudgeProvenance, WorkItemId } from "#shared/kernel/index.ts";
import { renderStickyCard, type StickyCardLink } from "#shared/presentation/index.ts";

export interface InvestigationCommentInput {
  readonly workItemId: WorkItemId;
  readonly outcome: "ready" | "prototype-ready" | "needs-human" | "failed";
  readonly capability?: "exploration" | "research";
  readonly branchName?: string;
  readonly artifacts?: readonly string[];
  readonly summary: string;
  readonly recommendations?: readonly string[];
  readonly judgeProvenance?: JudgeProvenance;
  readonly links?: readonly StickyCardLink[];
}

export function renderInvestigationComment(input: InvestigationCommentInput): string {
  const stickyOutcome =
    input.outcome === "needs-human" ? "needs-human" : input.outcome === "failed" ? "fail" : "pass";
  const capability = input.capability === "exploration" ? "exploration" : "research";
  const heading =
    capability === "exploration"
      ? `Explore Codebase - ${input.outcome}`
      : `Research Problem - ${input.outcome}`;
  const meta: Record<string, string> = {
    work_item: input.workItemId,
    outcome: input.outcome,
  };
  if (input.artifacts && input.artifacts.length > 0) {
    meta.artifacts = input.artifacts.join(",");
  }
  if (input.branchName && input.branchName.trim() !== "") {
    meta.branch = input.branchName.trim();
  }

  return renderStickyCard({
    capability,
    heading,
    outcome: stickyOutcome,
    meta,
    summary: input.summary,
    judgeProvenance: input.judgeProvenance,
    links: input.links,
    detailsSummary: "Investigation findings & artifacts",
    bulletItems: input.recommendations,
  });
}
