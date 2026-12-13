import type { JudgeProvenance, WorkItemId } from "#shared/kernel/index.ts";
import {
  dualReadStickyMarker,
  renderStickyCard,
  type StickyCardLink,
  sanitizeBoundedWorkItemComment,
  sanitizeInlineText,
} from "#shared/presentation/index.ts";
import {
  type CommentSelectionOptions,
  findLatestStickyWorkComment,
  selectWorkItemComments,
  type WorkItemComment,
  type WorkItemSnapshot,
} from "#shared/work-tracking/index.ts";

export interface WorkFailureMarkerInfo {
  readonly found: boolean;
  readonly source: "automation" | "factory" | "none";
  readonly commentId?: string;
  readonly attempt?: number;
  readonly reason?: string;
  readonly sha?: string;
}

export interface WorkContextBundle {
  readonly workItemId: WorkItemId;
  readonly sanitizedTitle: string;
  readonly sanitizedBody: string;
  readonly trustedComments: readonly {
    readonly id: string;
    readonly authorLogin: string;
    readonly createdAt: string;
    readonly sanitizedBody: string;
  }[];
  readonly latestFailure: WorkFailureMarkerInfo;
}

/**
 * Locate and parse the latest trusted work-implementation failure/status marker,
 * dual-reading `<!-- automation-work-implementation -->` and legacy
 * `<!-- factory-work-failure -->` / `<!-- factory-work-status -->`.
 */
export function parseLatestWorkFailureMarker(
  comments: readonly WorkItemComment[],
): WorkFailureMarkerInfo {
  const latest = findLatestStickyWorkComment(comments, "work-implementation");
  if (latest !== undefined) {
    const attemptRaw = Number(latest.marker.meta.attempt ?? "");
    return {
      found: true,
      source: latest.marker.source,
      commentId: latest.comment.id,
      ...(Number.isFinite(attemptRaw) && attemptRaw > 0
        ? { attempt: Math.trunc(attemptRaw) }
        : {}),
      ...(latest.marker.meta.reason === undefined
        ? {}
        : { reason: latest.marker.meta.reason }),
      ...(latest.marker.meta.sha === undefined
        ? {}
        : { sha: latest.marker.meta.sha }),
    };
  }
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment === undefined) {
      continue;
    }
    const parsed = dualReadStickyMarker(comment.body, "work-implementation");
    if (parsed.found) {
      return {
        found: true,
        source: parsed.source,
        commentId: comment.id,
      };
    }
  }
  return { found: false, source: "none" };
}

/** Filter and sanitize work-item body and trusted comments before building implementation prompts. */
export function buildWorkContextBundle(
  workItem: WorkItemSnapshot,
  comments: readonly WorkItemComment[],
  options: CommentSelectionOptions = {},
): WorkContextBundle {
  const trustedComments = selectWorkItemComments(comments, options);
  const latestFailure = parseLatestWorkFailureMarker(comments);
  return {
    workItemId: workItem.id,
    sanitizedTitle: sanitizeInlineText(workItem.title),
    sanitizedBody: sanitizeBoundedWorkItemComment(workItem.body, 16_000),
    trustedComments,
    latestFailure,
  };
}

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
