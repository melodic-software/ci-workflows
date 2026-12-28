import { parseOptions } from "./verify.mjs";

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const ORIGIN_SHA12 = "0123456789ab";

export function makeTelemetry({
  runId,
  attempt,
  pr,
  repo,
  baseRef = "main",
  outcome = "success",
  spanStatus = { code: 1, automation: "pass" },
}) {
  const stage = JSON.stringify({
    schemaVersion: 1,
    eventType: "stage.completed",
    stage: "review",
    status: "completed",
    repository: repo,
    runRef: { id: runId, attempt },
    dispatchMetadata: {
      capability: "pull-request-review",
      outcome,
      entityKind: "pr",
      entityId: String(pr),
      runId: String(runId),
      runAttempt: String(attempt),
      baseRef,
    },
  });
  const span = JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                status: { code: spanStatus.code },
                attributes: [
                  { key: "automation.stage", value: { stringValue: "review" } },
                  {
                    key: "automation.capability",
                    value: { stringValue: "pull-request-review" },
                  },
                  { key: "automation.status", value: { stringValue: spanStatus.automation } },
                  {
                    key: "cicd.pipeline.run.id",
                    value: { stringValue: String(runId) },
                  },
                  {
                    key: "automation.entity.kind",
                    value: { stringValue: "pr" },
                  },
                  {
                    key: "automation.entity.id",
                    value: { stringValue: String(pr) },
                  },
                  {
                    key: "automation.repository",
                    value: { stringValue: repo },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  return `${stage}\n${span}\n`;
}

export const passMeta = (sha) => `sha=${sha} outcome=pass code=pass security=pass`;
export const holdMeta = (sha) => `sha=${sha} outcome=hold code=pass security=pass`;
export const HOLD_TELEMETRY = {
  outcome: "hold",
  spanStatus: { code: 2, automation: "hold" },
};

export const makeReviewRun = (id, overrides = {}) => ({
  id,
  run_attempt: 1,
  path: ".github/workflows/on-pull-request-review.yml",
  head_sha: SHA_A,
  head_repository: { full_name: "acme/app" },
  event: "pull_request",
  pull_requests: [{ number: 9 }],
  status: "completed",
  conclusion: "success",
  check_suite_id: id + 100,
  html_url: `https://example.test/runs/${id}`,
  ...overrides,
});

export const makeVerdictCheck = (id, overrides = {}) => ({
  id,
  app: { slug: "github-actions" },
  name: "Review Pull Request / Publish Pipeline Verdict",
  status: "completed",
  conclusion: "success",
  started_at: "2026-12-21T10:00:00Z",
  completed_at: "2026-12-21T10:00:10Z",
  ...overrides,
});

export const makeVerdictArtifact = (runId, pr) => ({
  id: runId + 300,
  name: `automation-otel-review-${pr}-${runId}-1`,
  expired: false,
  workflow_run: { id: runId },
});

export const makeVerdictComment = (id, meta) => ({
  id,
  user: { type: "Bot", login: "review-bot[bot]", id: 42 },
  updated_at: "2026-12-21T10:00:05Z",
  body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 ${meta} -->`,
});

export const reviewOptions = (extra) =>
  parseOptions(JSON.stringify({ repository: "acme/app", "base-ref": "main", ...extra }), {});
