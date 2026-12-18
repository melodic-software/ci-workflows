import type { JudgeProvenance, WorkItemId } from "#shared/kernel/index.ts";
import {
  renderStickyCard,
  sanitizeMultilineText,
  type StickyCardLink,
} from "#shared/presentation/index.ts";
import type { TriageNextAction } from "./triage-handoff.ts";

export interface TriageCommentInput {
  readonly workItemId: WorkItemId;
  readonly outcome:
    | "ready"
    | "needs-clarification"
    | "blocked"
    | "already-fixed";
  readonly nextAction: TriageNextAction;
  readonly bodySha256: string;
  readonly summary: string;
  readonly reasons?: readonly string[];
  readonly details?: string;
  readonly judgeProvenance?: JudgeProvenance;
  readonly links?: readonly StickyCardLink[];
}

/** Render a canonical `<!-- automation-work-triage -->` sticky status card. */
export function renderTriageComment(input: TriageCommentInput): string {
  const stickyOutcome =
    input.outcome === "ready" || input.outcome === "already-fixed"
      ? "pass"
      : input.outcome === "needs-clarification"
        ? "needs-human"
        : "blocked";

  return renderStickyCard({
    capability: "work-triage",
    heading: `Triage Work Item - ${input.outcome}`,
    outcome: stickyOutcome,
    meta: {
      work_item: input.workItemId,
      outcome: input.outcome,
      next_action: input.nextAction,
      body_sha: input.bodySha256,
    },
    summary: escapePlainText(input.summary),
    ...(input.judgeProvenance === undefined
      ? {}
      : { judgeProvenance: input.judgeProvenance }),
    ...(input.links === undefined ? {} : { links: input.links }),
    detailsSummary: "Triage checklist & routing notes",
    ...(input.reasons === undefined
      ? {}
      : { bulletItems: input.reasons.map(escapePlainText) }),
    ...(input.details === undefined || input.details.trim() === ""
      ? {}
      : { detailsBody: fencePlainText(input.details) }),
  });
}

function escapePlainText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll(/[\\`~]/gu, "\\$&");
}

function fencePlainText(text: string): string {
  const safe = sanitizeMultilineText(text);
  const longestRun = Math.max(
    0,
    ...[...safe.matchAll(/`+/gu)].map(([run]) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${safe}\n${fence}`;
}
