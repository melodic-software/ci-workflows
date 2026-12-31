import path from "node:path";

import { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } from "#automation-core";

import type { handleAwaitCodexFallback } from "./commands/codex-fallback-wait.ts";
import { PR_VERDICT_COMMANDS } from "./commands/pr-verdicts.ts";

const API_BASE_URL = "https://api.example.test";
export const HEAD_SHA = "a".repeat(40);
export const OUR_BOT = { id: 41_898_282, login: "github-actions[bot]", type: "Bot" };
export const CODEX = { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" };
export const SECURITY_REQUEST = `@codex security review\n<!-- automation-codex-security-request:${HEAD_SHA} -->`;
export const CODE_REQUEST = `@codex review\n<!-- automation-codex-code-request:${HEAD_SHA} -->`;
export const LIMIT = [{ leg: "primary", result: "failure", failureClass: "rate-limit" }];

export const WAIT_PAYLOAD = {
  repository: "octo/repo",
  prNumber: 1,
  headSha: HEAD_SHA,
  apiBaseUrl: API_BASE_URL,
  needCodeReview: true,
  needSecurityReview: true,
};

export const verdictPayload = (dir: string, isSameRepo = true) => ({
  headSha: HEAD_SHA,
  ctxResult: "success",
  stage: "all",
  runCodeReview: true,
  runSecurityReview: true,
  specSkip: true,
  partitionSummary: {
    coverage_mode: "full",
    unseen_files: [],
    partitions: [{ id: "01", partitionId: "p01" }],
  },
  commentsFile: path.join(dir, "comments.json"),
  codeLegOutcomes: LIMIT,
  securityLegOutcomes: LIMIT,
  isSameRepo,
  degradation: { isSameRepo },
});

export function reduceVerdicts(ctx: Parameters<typeof handleAwaitCodexFallback>[0]) {
  const reduce = new Map(PR_VERDICT_COMMANDS).get("reduce-pr-verdicts");
  return JSON.parse(String(reduce?.(ctx).outputs?.["result-json"] ?? "{}"));
}

export function pagedResponse(
  url: string,
  pages: readonly (readonly object[])[],
  { nextHost = API_BASE_URL, status = 200 } = {},
) {
  const { pathname, searchParams } = new URL(url);
  const page = Number(searchParams.get("page") ?? 1);
  return Response.json(pages[page - 1] ?? [], {
    status,
    headers:
      page < pages.length ? { link: `<${nextHost}${pathname}?page=${page + 1}>; rel="next"` } : {},
  });
}
