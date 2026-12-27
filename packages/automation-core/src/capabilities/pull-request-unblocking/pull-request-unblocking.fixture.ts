import { parseGitHubPrSnapshot } from "#shared/code-hosting/index.ts";

const openSnapshot = (fields: {
  readonly number: number;
  readonly headSha: string;
  readonly checks: readonly Record<string, unknown>[];
  readonly mergeable?: string;
}) =>
  parseGitHubPrSnapshot({
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    unresolvedThreads: [],
    ...fields,
  });

export { openSnapshot };
