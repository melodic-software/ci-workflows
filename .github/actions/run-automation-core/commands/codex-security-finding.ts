import { isTrustedCodexCommentAuthor } from "#automation-core";
import {
  fetchPullRequestList,
  type PullRequestReadParams,
} from "./codex-fallback-http.ts";
import { addCodexFallbackFields } from "./payload.ts";

const SECURITY_FINDING_REGEX = /^\s*<!--\s*codex-security-review-finding:v1\b/u;

/**
 * Pass on whether Codex made a security finding on exactly this commit, resolved or not.
 * When the review comments can't all be read, it counts as one; the returned text says why.
 */
export async function recordCodexSecurityFinding(params: {
  readonly read: PullRequestReadParams;
  readonly payloadFile: string | undefined;
  readonly headSha: string;
  readonly expectedBotUserId: number;
  readonly expectedBotLogin: string;
}): Promise<string> {
  const read = () =>
    fetchPullRequestList(params.read, `pulls/${params.read.prNumber}/comments`);
  const first = await read();
  const list = first.ok ? first : await read();
  const items = list.ok ? list.items : [];
  const found = items.some(
    ({ user, body, original_commit_id: commit }) =>
      isTrustedCodexCommentAuthor(
        user as Parameters<typeof isTrustedCodexCommentAuthor>[0],
        params.expectedBotUserId,
        params.expectedBotLogin,
      ) &&
      commit === params.headSha &&
      SECURITY_FINDING_REGEX.test(String(body)),
  );
  const complete = list.ok && list.complete;
  addCodexFallbackFields(params.payloadFile, {
    securityFindingOnHead: found || !complete,
  });
  return list.ok ? (complete ? "" : "too many comments") : list.error;
}
