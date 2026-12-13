import {
  dualReadStickyMarker,
  type StickyMarkerMatch,
  sanitizeBoundedWorkItemComment,
} from "#shared/presentation/index.ts";
import type { WorkItemComment } from "./issue-reader.ts";
import { type ActorTrustOptions, isTrustedActor } from "./trusted-actors.ts";

const DEFAULT_MAX_COMMENTS = 20;
const DEFAULT_MAX_COMMENT_CHARS = 4000;
const DEFAULT_MAX_TOTAL_CHARS = 24_000;

export interface SelectedWorkItemComment {
  readonly id: string;
  readonly authorLogin: string;
  readonly createdAt: string;
  readonly sanitizedBody: string;
}

export interface CommentSelectionOptions extends ActorTrustOptions {
  readonly maxComments?: number;
  readonly maxCommentChars?: number;
  readonly maxTotalChars?: number;
}

export interface StickyCommentLookup {
  readonly comment: WorkItemComment;
  readonly marker: StickyMarkerMatch;
}

/**
 * Select and sanitize trusted comments from a work item within bounded
 * count and character budgets, dropping untrusted comments to prevent
 * prompt injection.
 */
export function selectWorkItemComments(
  comments: readonly WorkItemComment[],
  options: CommentSelectionOptions = {},
): readonly SelectedWorkItemComment[] {
  const maxComments = Math.max(
    0,
    Math.trunc(options.maxComments ?? DEFAULT_MAX_COMMENTS),
  );
  const maxCommentChars = Math.max(
    1,
    Math.trunc(options.maxCommentChars ?? DEFAULT_MAX_COMMENT_CHARS),
  );
  const maxTotalChars = Math.max(
    1,
    Math.trunc(options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS),
  );

  const selected: SelectedWorkItemComment[] = [];
  let usedChars = 0;

  for (const comment of comments) {
    if (selected.length >= maxComments) {
      break;
    }
    const actor = {
      login: comment.authorLogin,
      ...(comment.authorAssociation === undefined
        ? {}
        : { authorAssociation: comment.authorAssociation }),
    };
    if (!isTrustedActor(actor, options)) {
      continue;
    }
    const sanitizedBody = sanitizeBoundedWorkItemComment(
      comment.body,
      maxCommentChars,
    );
    if (sanitizedBody.length === 0) {
      continue;
    }
    if (usedChars + sanitizedBody.length > maxTotalChars) {
      break;
    }
    usedChars += sanitizedBody.length;
    selected.push({
      id: comment.id,
      authorLogin: comment.authorLogin,
      createdAt: comment.createdAt,
      sanitizedBody,
    });
  }
  return selected;
}

/**
 * Locate the newest trusted sticky status comment for a capability,
 * dual-reading both `<!-- automation-<capability> -->` and legacy `<!-- factory-* -->`.
 */
export function findLatestStickyWorkComment(
  comments: readonly WorkItemComment[],
  capability: string,
  options: ActorTrustOptions = {},
): StickyCommentLookup | undefined {
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment === undefined) {
      continue;
    }
    const actor = {
      login: comment.authorLogin,
      ...(comment.authorAssociation === undefined
        ? {}
        : { authorAssociation: comment.authorAssociation }),
    };
    if (!isTrustedActor(actor, options)) {
      continue;
    }
    const marker = dualReadStickyMarker(comment.body, capability);
    if (marker.found) {
      return { comment, marker };
    }
  }
  return undefined;
}

/** Find the newest trusted triage sticky comment (dual-reading `work-triage` + legacy intake/dossier). */
export function findTrustedTriageComment(
  comments: readonly WorkItemComment[],
  options: ActorTrustOptions = {},
): StickyCommentLookup | undefined {
  return findLatestStickyWorkComment(comments, "work-triage", options);
}
