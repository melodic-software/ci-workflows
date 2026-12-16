import assert from "node:assert/strict";
import { test } from "node:test";

import { computeFleetStatus, renderStatusOutput } from "./index.ts";

const SHA = "a".repeat(40);

test("status slice projects sorted multi-repo fleet status and formats --json and --pretty", () => {
  const report = computeFleetStatus(
    [
      {
        owner: "org",
        repo: "repo-b",
        observedAt: "2026-12-03T12:00:00Z",
        openReadyIssues: 3,
        activeWipSlots: 1,
        maxConcurrent: 4,
        prs: [
          {
            number: 7,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
        ],
      },
      {
        owner: "org",
        repo: "repo-a",
        observedAt: "2026-12-03T12:00:00Z",
        prs: [
          {
            number: 5,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "FAILURE" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
        ],
      },
    ],
    { observedAt: "2026-12-03T12:00:00Z" },
  );

  assert.equal(report.schemaVersion, 1);
  assert.equal(report.summary.repoCount, 2);
  assert.equal(report.summary.readyPrs, 1);
  assert.equal(report.summary.blockedPrs, 1);
  assert.equal(report.summary.ciRegressions, 1);
  assert.equal(report.repositories[0]?.repository, "org/repo-a");
  assert.equal(report.repositories[1]?.repository, "org/repo-b");

  const json = JSON.parse(renderStatusOutput(report, { ndjson: true })) as {
    readonly schemaVersion: number;
    readonly kind: string;
    readonly summary: { readonly totalPrs: number };
  };
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.kind, "status");
  assert.equal(json.summary.totalPrs, 2);

  const pretty = renderStatusOutput(report, { pretty: true });
  assert.match(pretty, /Repository status/u);
  assert.match(pretty, /org\/repo-a/u);
  assert.match(pretty, /#5/u);
});
