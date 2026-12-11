/**
 * Pure Policy Pass: trusted issue comment filtering and bounding
 * for staged `work-resolve` context payloads (zero Node builtins, zero I/O).
 */

import {
  isTrustedOrgActor,
  normalizeBotBaseLogin,
} from "../../shared/trusted-actors.ts";
import { utf8ByteLength } from "../../shared/utf8.ts";
import {
  boundCommentBody,
  hasSubstantiveFactoryBotMarker,
  isPureMachineNoiseBotComment,
  type SanitizeWorkCommentOptions,
  sanitizeWorkCommentBody,
} from "./work-comment-sanitize.ts";

export { type SanitizeWorkCommentOptions, sanitizeWorkCommentBody };

export const DEFAULT_MAX_WORK_COMMENTS = 20;
export const DEFAULT_MAX_WORK_COMMENT_BYTES = 2400;
export const DEFAULT_MAX_WORK_COMMENTS_BYTES = 16000;

export interface RawIssueCommentActor {
  readonly __typename?: string | undefined;
  readonly login?: string | undefined;
}

export interface RawIssueCommentInput {
  readonly id?: number | null | undefined;
  readonly databaseId?: number | null | undefined;
  readonly user?:
    | {
        readonly login?: string | undefined;
        readonly type?: string | undefined;
      }
    | null
    | undefined;
  readonly author?: RawIssueCommentActor | null | undefined;
  readonly editor?: RawIssueCommentActor | null | undefined;
  readonly author_association?: string | undefined;
  readonly authorAssociation?: string | undefined;
  readonly authorLogin?: string | undefined;
  readonly authorType?: string | undefined;
  readonly created_at?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updated_at?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly lastEditedAt?: string | null | undefined;
  readonly includesCreatedEdit?: boolean | undefined;
  readonly body?: string | null | undefined;
}

export interface SelectWorkCommentsOptions {
  readonly maxComments?: number | undefined;
  readonly maxCommentBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly trustedOrgBots?: readonly string[] | undefined;
}

export interface WorkContextComment {
  readonly id: number | null;
  readonly author: string;
  readonly author_type: "User" | "Bot";
  readonly author_association: string;
  readonly trust_kind: "org-member" | "org-bot";
  readonly created_at: string;
  readonly body: string;
}

export interface SelectWorkCommentsResult {
  readonly comments: readonly WorkContextComment[];
  readonly omittedCount: number;
}

function isTrustedCommentEditor(input: {
  readonly comment: RawIssueCommentInput;
  readonly authorLogin: string;
  readonly authorType: string;
  readonly createdAt: string;
  readonly trustedOrgBots?: readonly string[] | undefined;
}): boolean {
  const { comment, authorLogin, authorType, createdAt } = input;
  const updatedAt = String(
    comment.updated_at ?? comment.updatedAt ?? "",
  ).trim();
  const hasEditTimestamp =
    comment.lastEditedAt !== undefined
      ? Boolean(comment.lastEditedAt)
      : updatedAt !== "" && createdAt !== "" && updatedAt !== createdAt;
  const wasEdited = hasEditTimestamp || Boolean(comment.includesCreatedEdit);

  if (!wasEdited && comment.editor == null) {
    return true;
  }
  if (!comment.editor) {
    return false;
  }
  const editorLogin = String(comment.editor.login ?? "").trim();
  const editorType = String(comment.editor.__typename ?? "User").trim();
  if (editorLogin === "") {
    return false;
  }
  if (
    editorType === authorType &&
    normalizeBotBaseLogin(editorLogin) === normalizeBotBaseLogin(authorLogin)
  ) {
    return true;
  }
  if (editorType === "Bot") {
    return isTrustedOrgActor({
      authorLogin: editorLogin,
      authorType: "Bot",
      ...(input.trustedOrgBots !== undefined
        ? { trustedOrgBots: input.trustedOrgBots }
        : {}),
    }).trusted;
  }
  return false;
}

function normalizePositiveInt(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Filter raw issue comments to trusted org members and verified org bots,
 * reject unverified comment edits, drop empty or pure machine-noise comments,
 * sanitize bodies, and bound count and byte budget while keeping newest first.
 */
export function selectTrustedWorkComments(
  rawComments: readonly RawIssueCommentInput[],
  options: SelectWorkCommentsOptions = {},
): SelectWorkCommentsResult {
  const maxComments = normalizePositiveInt(
    options.maxComments,
    DEFAULT_MAX_WORK_COMMENTS,
  );
  const maxCommentBytes = normalizePositiveInt(
    options.maxCommentBytes,
    DEFAULT_MAX_WORK_COMMENT_BYTES,
  );
  const maxTotalBytes = normalizePositiveInt(
    options.maxTotalBytes,
    DEFAULT_MAX_WORK_COMMENTS_BYTES,
  );

  const eligible: WorkContextComment[] = [];
  for (const comment of rawComments) {
    if (!comment || typeof comment !== "object") continue;
    const authorLogin = String(
      comment.user?.login ?? comment.author?.login ?? comment.authorLogin ?? "",
    ).trim();
    const rawType = String(
      comment.user?.type ??
        comment.author?.__typename ??
        comment.authorType ??
        "User",
    ).trim();
    const authorAssociation = String(
      comment.author_association ?? comment.authorAssociation ?? "",
    )
      .trim()
      .toUpperCase();
    const createdAt = String(comment.created_at ?? comment.createdAt ?? "");

    const trust = isTrustedOrgActor({
      authorLogin,
      authorType: rawType,
      authorAssociation,
      ...(options.trustedOrgBots !== undefined
        ? { trustedOrgBots: options.trustedOrgBots }
        : {}),
    });
    if (!trust.trusted) continue;
    if (
      !isTrustedCommentEditor({
        comment,
        authorLogin,
        authorType: rawType,
        createdAt,
        ...(options.trustedOrgBots !== undefined
          ? { trustedOrgBots: options.trustedOrgBots }
          : {}),
      })
    ) {
      continue;
    }

    const trustKind =
      trust.actorKind === "org-bot"
        ? ("org-bot" as const)
        : ("org-member" as const);

    const rawBody = String(comment.body ?? "");
    if (trustKind === "org-bot") {
      if (isPureMachineNoiseBotComment(rawBody)) continue;
      if (
        normalizeBotBaseLogin(authorLogin) === "github-actions" &&
        !hasSubstantiveFactoryBotMarker(rawBody)
      ) {
        continue;
      }
    }

    const sanitized = sanitizeWorkCommentBody(rawBody, {
      stripBotFooter: trustKind === "org-bot",
    });
    if (sanitized === "") continue;

    const boundedBody = boundCommentBody(sanitized, maxCommentBytes);
    if (boundedBody === "") continue;

    const commentId =
      typeof comment.id === "number"
        ? comment.id
        : typeof comment.databaseId === "number"
          ? comment.databaseId
          : null;

    eligible.push(
      Object.freeze({
        id: commentId,
        author: authorLogin,
        author_type: trustKind === "org-bot" ? "Bot" : "User",
        author_association: authorAssociation,
        trust_kind: trustKind,
        created_at: createdAt,
        body: boundedBody,
      }),
    );
  }

  const keptReverse: WorkContextComment[] = [];
  let usedBytes = 0;
  for (let idx = eligible.length - 1; idx >= 0; idx -= 1) {
    if (keptReverse.length >= maxComments) break;
    const item = eligible[idx];
    if (!item) continue;
    const itemBytes = utf8ByteLength(item.body);
    if (usedBytes + itemBytes <= maxTotalBytes) {
      keptReverse.push(item);
      usedBytes += itemBytes;
      continue;
    }
    if (keptReverse.length === 0 && maxTotalBytes > 0) {
      const clippedBody = boundCommentBody(
        item.body,
        Math.min(maxCommentBytes, maxTotalBytes),
      );
      if (clippedBody !== "") {
        keptReverse.push(Object.freeze({ ...item, body: clippedBody }));
      }
    }
    break;
  }

  keptReverse.reverse();
  return Object.freeze({
    comments: Object.freeze(keptReverse),
    omittedCount: Math.max(0, eligible.length - keptReverse.length),
  });
}
