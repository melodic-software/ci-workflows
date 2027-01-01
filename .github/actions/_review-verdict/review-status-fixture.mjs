import { REVIEW_STATUS_CONTEXT, REVIEW_STATUS_WRITER } from "#automation-core/code-hosting";

export const reviewStatus = (
  description,
  { login = REVIEW_STATUS_WRITER, runId = 100, writtenAt = "2026-12-20T08:00:00Z" } = {},
) => ({
  context: REVIEW_STATUS_CONTEXT,
  creator: { login, type: "Bot" },
  description,
  created_at: writtenAt,
  target_url: `https://github.com/acme/app/actions/runs/${runId}`,
});

export const withReviewStatuses = (statusesOf, request) => async (route, params) => {
  const sha = /^GET \/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/statuses\?/u.exec(route)?.[1];
  return sha === undefined ? request(route, params) : { data: statusesOf(sha) };
};
