import { isKnownBotAccount } from "#shared/code-hosting/index.ts";
import type { ReviewThreadIR } from "#shared/kernel/index.ts";

export interface BotReviewThread extends ReviewThreadIR {
  readonly authorLogin?: string;
}

export interface BotThreadTriageResult {
  readonly autoResolvableBotThreadIds: readonly string[];
  readonly activeBotThreadIds: readonly string[];
  readonly humanOpenThreadIds: readonly string[];
}

/**
 * Purely partition unresolved review threads into auto-resolvable outdated bot threads,
 * active bot threads, and human-authored threads requiring reviewer attention.
 */
export function triageBotThreads(
  threads: readonly BotReviewThread[],
  extraTrustedBots: readonly string[] = [],
): BotThreadTriageResult {
  const extraBotSet = new Set(
    extraTrustedBots.map((login) => login.trim().toLowerCase()),
  );
  const autoResolvableBotThreadIds: string[] = [];
  const activeBotThreadIds: string[] = [];
  const humanOpenThreadIds: string[] = [];

  for (const thread of threads) {
    if (thread.resolved) {
      continue;
    }
    const login = thread.authorLogin?.trim().toLowerCase() ?? "";
    const isBot =
      login.length > 0 && (isKnownBotAccount(login) || extraBotSet.has(login));
    if (!isBot) {
      humanOpenThreadIds.push(thread.id);
      continue;
    }
    if (thread.outdated) {
      autoResolvableBotThreadIds.push(thread.id);
    } else {
      activeBotThreadIds.push(thread.id);
    }
  }

  return {
    autoResolvableBotThreadIds,
    activeBotThreadIds,
    humanOpenThreadIds,
  };
}
