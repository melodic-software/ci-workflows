import { isKnownBotAccount } from "#shared/code-hosting/index.ts";
import type { ReviewThreadIR } from "#shared/kernel/index.ts";

export interface ThreadAuthor {
  readonly __typename: string;
  readonly login: string;
}

export interface BotReviewThread extends ReviewThreadIR {
  readonly authors: readonly (ThreadAuthor | null)[];
}

export interface BotThreadTriageResult {
  readonly autoResolvableBotThreadIds: readonly string[];
  readonly activeBotThreadIds: readonly string[];
  readonly humanOpenThreadIds: readonly string[];
}

const isKnownBot = (author: ThreadAuthor | null): boolean =>
  author !== null && isKnownBotAccount(author.login, author.__typename);

export function triageBotThreads(threads: readonly BotReviewThread[]): BotThreadTriageResult {
  const autoResolvableBotThreadIds: string[] = [];
  const activeBotThreadIds: string[] = [];
  const humanOpenThreadIds: string[] = [];

  for (const thread of threads) {
    if (thread.resolved) {
      continue;
    }
    if (thread.authors.length === 0 || !thread.authors.every(isKnownBot)) {
      humanOpenThreadIds.push(thread.id);
      continue;
    }
    if (thread.outdated) {
      autoResolvableBotThreadIds.push(thread.id);
    } else {
      activeBotThreadIds.push(thread.id);
    }
  }

  return { autoResolvableBotThreadIds, activeBotThreadIds, humanOpenThreadIds };
}
