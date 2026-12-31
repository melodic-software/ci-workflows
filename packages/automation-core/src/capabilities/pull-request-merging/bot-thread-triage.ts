import {
  isKnownBotAccount,
  isTrustedAutomationBotComment,
  normalizeBotBaseLogin,
} from "#shared/code-hosting/index.ts";

interface ThreadAuthor {
  readonly __typename: string;
  readonly login: string;
}

interface Connection<Node> {
  readonly totalCount: number;
  readonly nodes: readonly Node[] | null;
}

interface ThreadComment {
  readonly author: ThreadAuthor | null;
  readonly body: string;
  readonly lastEditedAt: string | null;
  readonly editor: ThreadAuthor | null;
  readonly userContentEdits: Connection<{ readonly editor: ThreadAuthor | null } | null> | null;
}

export interface BotReviewThread {
  readonly id: string;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly resolvedBy: { readonly login: string } | null;
  readonly comments: Connection<ThreadComment>;
}

export interface BotThreadTriageResult {
  readonly autoResolvableBotThreadIds: readonly string[];
  readonly activeBotThreadIds: readonly string[];
  readonly humanOpenThreadIds: readonly string[];
}

const CRITICAL_FINDING_RE =
  /(?<![a-z0-9])(?:critical|block(?:ing|ers?)|P0)(?![a-z0-9])|[\u{1F534}\u{1F7E5}\u{1F6D1}\u{1F6A8}]/iu;
const LOWER_RATING_RE =
  /(?<![\s\S])[^\n]{0,20}!\[P[1-3] Badge\]|(?<![\s\S])\s{0,10}\*\*(?:important|suggestion)(?:\*\*|[:,]|\s\()|^[>*_`#\s]{0,10}severity\b[*_`:\s]{1,10}(?:important|suggestion)\b/imu;

const botLogin = (actor: ThreadAuthor | null | undefined): string =>
  actor?.__typename === "Bot" ? normalizeBotBaseLogin(actor.login) : "";

const isKnownBot = (login: string): boolean => isKnownBotAccount(login, "Bot");

function readAllComments({ comments }: BotReviewThread): readonly ThreadComment[] {
  const nodes = comments?.nodes ?? [];
  return nodes.length === comments?.totalCount ? nodes : [];
}

function isEditedOnlyByAuthor(comment: ThreadComment): boolean {
  const { author, editor, lastEditedAt, userContentEdits } = comment;
  if (userContentEdits === undefined) return false;
  const edits = userContentEdits?.nodes ?? [];
  const editors = edits.map((edit) => edit?.editor);
  if (editor !== null || lastEditedAt !== null) {
    if (edits.length === 0) return false;
    editors.push(editor);
  }
  return (
    edits.length === (userContentEdits?.totalCount ?? 0) &&
    editors.every((actor) => botLogin(actor) === botLogin(author))
  );
}

function commentsReason(
  comments: readonly ThreadComment[],
  isReviewer: (login: string) => boolean,
): string {
  for (const comment of comments) {
    if (!isReviewer(botLogin(comment.author)) || isTrustedAutomationBotComment(comment)) {
      return "not every comment is by a configured reviewer bot";
    }
    if (!isEditedOnlyByAuthor(comment)) return "someone else may have edited it";
    if (typeof comment.body !== "string" || CRITICAL_FINDING_RE.test(comment.body)) {
      return "it may be rated critical";
    }
  }
  return LOWER_RATING_RE.test(comments[0]?.body ?? "") ? "" : "it has no rating below critical";
}

export function reasonToLeaveThreadOpen(
  thread: BotReviewThread,
  isReviewer: (login: string) => boolean,
): string {
  if (thread.isResolved !== false) return "it is already closed";
  if (thread.resolvedBy !== null) return "someone closed it before";
  const comments = readAllComments(thread);
  if (comments.length === 0) return "not all of its comments could be read";
  return (
    commentsReason(comments, isReviewer) ||
    (thread.isOutdated ? "" : "GitHub does not mark it outdated")
  );
}

export function triageBotThreads(threads: readonly BotReviewThread[]): BotThreadTriageResult {
  const autoResolvableBotThreadIds: string[] = [];
  const activeBotThreadIds: string[] = [];
  const humanOpenThreadIds: string[] = [];

  for (const thread of threads) {
    if (thread.isResolved) {
      continue;
    }
    const comments = readAllComments(thread);
    if (comments.length === 0 || !comments.every(({ author }) => isKnownBot(botLogin(author)))) {
      humanOpenThreadIds.push(thread.id);
      continue;
    }
    if (reasonToLeaveThreadOpen(thread, isKnownBot)) {
      activeBotThreadIds.push(thread.id);
    } else {
      autoResolvableBotThreadIds.push(thread.id);
    }
  }

  return { autoResolvableBotThreadIds, activeBotThreadIds, humanOpenThreadIds };
}
