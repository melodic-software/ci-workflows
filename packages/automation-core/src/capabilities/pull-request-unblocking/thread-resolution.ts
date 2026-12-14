import { isKnownBotAccount } from "#shared/code-hosting/index.ts";
import type { ReviewThreadIR } from "#shared/kernel/index.ts";

export interface AnnotatedReviewThread extends ReviewThreadIR {
  readonly authorLogin?: string;
}

export interface AutoResolvableThreadsResult {
  readonly autoResolvableThreadIds: readonly string[];
  readonly manualThreadIds: readonly string[];
}

export interface ThreadResolutionValidationResult {
  readonly valid: boolean;
  readonly improperlyResolvedIds: readonly string[];
  readonly remainingUnresolvedCount: number;
}

/**
 * Identify unresolved review threads safe for automated resolution (outdated
 * threads or outdated/superseded bot-authored threads) while preserving active human feedback.
 */
export function evaluateAutoResolvableThreads(
  threads: readonly AnnotatedReviewThread[],
  options: {
    readonly allowNonOutdatedBotThreads?: boolean;
  } = {},
): AutoResolvableThreadsResult {
  const autoResolvableThreadIds: string[] = [];
  const manualThreadIds: string[] = [];

  for (const thread of threads) {
    if (thread.resolved) {
      continue;
    }
    const isBot =
      thread.authorLogin !== undefined && isKnownBotAccount(thread.authorLogin);
    if (thread.outdated && (isBot || thread.authorLogin === undefined)) {
      autoResolvableThreadIds.push(thread.id);
      continue;
    }
    if (isBot && options.allowNonOutdatedBotThreads) {
      autoResolvableThreadIds.push(thread.id);
      continue;
    }
    manualThreadIds.push(thread.id);
  }

  return {
    autoResolvableThreadIds,
    manualThreadIds,
  };
}

/**
 * Post-validate that automated thread resolution only closed authorized thread IDs
 * and never resolved protected manual reviewer threads.
 */
export function validateResolvedThreads(
  beforeThreads: readonly AnnotatedReviewThread[],
  afterThreads: readonly AnnotatedReviewThread[],
  allowedResolvedIds: ReadonlySet<string>,
): ThreadResolutionValidationResult {
  const afterById = new Map(afterThreads.map((t) => [t.id, t]));
  const improperlyResolvedIds: string[] = [];

  for (const before of beforeThreads) {
    if (before.resolved) {
      continue;
    }
    const after = afterById.get(before.id);
    const nowResolved = after === undefined ? true : after.resolved;
    if (nowResolved && !allowedResolvedIds.has(before.id)) {
      improperlyResolvedIds.push(before.id);
    }
  }

  const remainingUnresolvedCount = afterThreads.filter(
    (thread) => !thread.resolved,
  ).length;

  return {
    valid: improperlyResolvedIds.length === 0,
    improperlyResolvedIds,
    remainingUnresolvedCount,
  };
}
