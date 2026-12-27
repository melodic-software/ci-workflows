import type { ChangeRef } from "#shared/kernel/index.ts";
import { readStickyMarker, type StickyMarkerMatch } from "#shared/presentation/index.ts";

import { TRUSTED_AUTOMATION_BOT_LOGINS } from "./github-bots.ts";

export { parseGitHubPrSnapshot } from "./pr-snapshot-parser.ts";

export interface PullRequestCommentRecord {
  readonly id: string;
  readonly authorLogin: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface StickyVerdictReadResult {
  readonly comment: PullRequestCommentRecord;
  readonly marker: StickyMarkerMatch;
  readonly headSha?: string;
}

export function toChangeRef(input: {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly url?: string;
}): ChangeRef {
  return {
    provider: "github",
    id: String(input.number),
    url: input.url ?? `https://github.com/${input.owner}/${input.repo}/pull/${input.number}`,
    headSha: input.headSha,
  };
}

export function findLatestStickyPrVerdictComment(
  comments: readonly PullRequestCommentRecord[],
  trustedAuthors: readonly string[] = TRUSTED_AUTOMATION_BOT_LOGINS,
): StickyVerdictReadResult | undefined {
  const allowed = new Set(trustedAuthors.map((name) => name.toLowerCase()));
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment === undefined) {
      continue;
    }
    if (!allowed.has(comment.authorLogin.toLowerCase())) {
      continue;
    }
    const marker = readStickyMarker(comment.body, "review-pull-request");
    if (marker.found) {
      return {
        comment,
        marker,
        ...(marker.meta.sha === undefined ? {} : { headSha: marker.meta.sha }),
      };
    }
  }
  return undefined;
}
