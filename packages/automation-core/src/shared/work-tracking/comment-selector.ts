import { sanitizeBoundedWorkItemComment } from "#shared/presentation/index.ts";

import type { WorkItemComment } from "./issue-reader.ts";

const DEFAULT_MAX_COMMENTS = 20;
const DEFAULT_MAX_COMMENT_CHARS = 4000;
const DEFAULT_MAX_TOTAL_CHARS = 24_000;

export interface SelectedWorkItemComment {
  readonly id: string;
  readonly authorLogin: string;
  readonly createdAt: string;
  readonly sanitizedBody: string;
}

export interface CommentSelectionOptions {
  readonly maxComments?: number;
  readonly maxCommentChars?: number;
  readonly maxTotalChars?: number;
}

export function selectWorkItemComments(
  comments: readonly WorkItemComment[],
  options: CommentSelectionOptions = {},
): readonly SelectedWorkItemComment[] {
  const maxComments = Math.max(0, Math.trunc(options.maxComments ?? DEFAULT_MAX_COMMENTS));
  const maxCommentChars = Math.max(
    1,
    Math.trunc(options.maxCommentChars ?? DEFAULT_MAX_COMMENT_CHARS),
  );
  const maxTotalChars = Math.max(1, Math.trunc(options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS));

  const selected: SelectedWorkItemComment[] = [];
  let usedChars = 0;

  for (const comment of comments) {
    if (selected.length >= maxComments) {
      break;
    }
    if (!comment.authorTrusted) {
      continue;
    }
    const sanitizedBody = sanitizeBoundedWorkItemComment(comment.body, maxCommentChars);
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
