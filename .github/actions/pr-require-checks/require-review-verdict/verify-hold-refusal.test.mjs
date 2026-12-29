import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { verifyReviewVerdict } from "./verify.mjs";
import {
  HOLD_TELEMETRY,
  holdMeta,
  makeReviewRun,
  makeTelemetry,
  makeVerdictArtifact,
  makeVerdictCheck,
  makeVerdictComment,
  passMeta,
  reviewOptions,
  SHA_A,
  SHA_B,
} from "./verify-test-fixtures.mjs";

describe("require-review-verdict when a review run finished green with outcome=hold", () => {
  const BOT_OPTIONS = { "verdict-bot-login": "review-bot[bot]", "verdict-bot-id": 42 };
  const PASS_TELEMETRY = {};

  function makeHeldGh({
    event = "pull_request",
    comment = holdMeta(SHA_A),
    telemetry,
    includeTelemetryArtifact = true,
    includeNonPassArtifact = true,
    authorLogin = "alice",
  }) {
    const actor = { type: "User", id: 666 };
    const isDispatched = event === "workflow_dispatch";
    const run = makeReviewRun(100, {
      event,
      ...(isDispatched ? { head_branch: "main", actor, triggering_actor: actor } : {}),
    });
    const checks = [
      makeVerdictCheck(300),
      makeVerdictCheck(301, { name: "Verify Trigger / Verify Trigger" }),
    ];
    const artifacts = [
      ...(includeTelemetryArtifact ? [makeVerdictArtifact(100, 9)] : []),
      { ...makeVerdictArtifact(100, 9), id: 401, name: "automation-pr-context-9-1" },
      ...(includeNonPassArtifact
        ? [
            {
              ...makeVerdictArtifact(100, 9),
              id: 402,
              name: "automation-review-nonpass-state-9-100-1",
            },
          ]
        : []),
    ];
    const pullRequest = {
      head: { sha: SHA_A, repo: { full_name: "acme/app" } },
      user: { login: authorLogin },
    };
    const routes = [
      ["event=workflow_dispatch", { workflow_runs: isDispatched ? [run] : [] }],
      [`head_sha=${SHA_A}`, { workflow_runs: isDispatched ? [] : [run] }],
      ["check-suites/200/", { check_runs: checks }],
      ["git/ref/heads/main", { object: { sha: SHA_B } }],
      [`compare/${SHA_B}...${SHA_A}`, { status: "behind" }],
      ["runs/100/artifacts", { artifacts }],
      ["issues/9/comments", [makeVerdictComment(500, comment)]],
      ["pulls/9", pullRequest],
    ];
    return {
      queryMergeQueue: () => ({
        data: {
          repository: {
            mergeQueue: {
              entries: { totalCount: 1, nodes: [{ position: 1, pullRequest: { number: 9 } }] },
            },
          },
        },
      }),
      rest: (endpoint) => routes.find(([part]) => endpoint.includes(part))?.[1] ?? [],
      readArtifactFile: (_repo, _id, member) =>
        ({
          "partition-summary.json": JSON.stringify({
            pr_number: 9,
            head_sha: SHA_A,
            base_ref: "main",
          }),
          "telemetry.jsonl": makeTelemetry({
            runId: 100,
            attempt: 1,
            pr: 9,
            repo: "acme/app",
            ...telemetry,
          }),
        })[member] ?? "",
      sleep() {},
    };
  }

  const verifyHeld = ({ eventName = "pull_request", options, ...held }) =>
    verifyReviewVerdict({
      gh: makeHeldGh(held),
      eventName,
      prNumber: 9,
      headSha: SHA_A,
      options: reviewOptions({
        "github-ref": `refs/heads/gh-readonly-queue/main/pr-9-${SHA_B}`,
        ...options,
      }),
    });

  test("the same run is accepted when it passed, so the fixture can pass the gate", () => {
    for (const event of ["pull_request", "workflow_dispatch"]) {
      const passed = {
        event,
        comment: passMeta(SHA_A),
        telemetry: PASS_TELEMETRY,
        options: BOT_OPTIONS,
      };
      assert.equal(verifyHeld(passed).verdict, "pass", event);
    }
  });

  for (const [label, held, reason] of [
    [
      "a pull request run by its telemetry alone",
      { telemetry: HOLD_TELEMETRY },
      /telemetry artifact status: invalid/u,
    ],
    [
      "a pull request run by its verdict comment alone",
      { telemetry: PASS_TELEMETRY, options: BOT_OPTIONS },
      /verdict comment invalid: not_pass/u,
    ],
    [
      "a queued pull request",
      { eventName: "merge_group", telemetry: HOLD_TELEMETRY, options: BOT_OPTIONS },
      /telemetry artifact status: invalid/u,
    ],
    [
      "a hand-started run",
      { event: "workflow_dispatch", telemetry: HOLD_TELEMETRY, options: BOT_OPTIONS },
      /verdict comment status: not_pass/u,
    ],
    [
      "a hand-started run without a configured verdict bot",
      { event: "workflow_dispatch", telemetry: HOLD_TELEMETRY },
      /verdict comment status: missing/u,
    ],
    [
      "an exempt run with missing telemetry when non-pass artifact exists",
      {
        includeTelemetryArtifact: false,
        options: { exempt: true, "exempt-label": "test-exempt" },
      },
      /ended in non-pass state/u,
    ],
    [
      "an exempt run with missing telemetry and hold verdict comment",
      {
        includeTelemetryArtifact: false,
        includeNonPassArtifact: false,
        options: { ...BOT_OPTIONS, exempt: true, "exempt-label": "test-exempt" },
      },
      /verdict comment invalid: not_pass/u,
    ],
    [
      "an exempt run with missing telemetry, no pass artifact, and no verdict bot",
      {
        includeTelemetryArtifact: false,
        includeNonPassArtifact: false,
        options: { exempt: true, "exempt-label": "test-exempt" },
      },
      /no pass artifact or configured verdict bot/u,
    ],
  ]) {
    test(`refuses ${label}`, () => {
      assert.throws(() => verifyHeld(held), reason);
    });
  }

  test("attempt 1 non-pass artifact does not block a passing attempt 2 exempt run", () => {
    const gh = makeHeldGh({
      includeTelemetryArtifact: false,
      includeNonPassArtifact: true,
      comment: passMeta(SHA_A),
    });
    const origRest = gh.rest;
    gh.rest = (endpoint) => {
      const res = origRest(endpoint);
      if (endpoint.includes(`head_sha=${SHA_A}`)) {
        return { workflow_runs: res.workflow_runs.map((r) => ({ ...r, run_attempt: 2 })) };
      }
      return res;
    };
    const res = verifyReviewVerdict({
      gh,
      eventName: "pull_request",
      prNumber: 9,
      headSha: SHA_A,
      options: reviewOptions({
        ...BOT_OPTIONS,
        exempt: true,
        "exempt-label": "test-exempt",
      }),
    });
    assert.equal(res.verdict, "exempt");
  });

  test("exempt run with missing telemetry and no verdict bot passes on non-expired pass artifact and refuses expired", () => {
    const makePassGh = (expired) => {
      const gh = makeHeldGh({ includeTelemetryArtifact: false, includeNonPassArtifact: false });
      const origRest = gh.rest;
      gh.rest = (endpoint) => {
        const res = origRest(endpoint);
        if (endpoint.includes("runs/100/artifacts")) {
          return {
            artifacts: [
              ...res.artifacts,
              {
                ...makeVerdictArtifact(100, 9),
                id: 403,
                name: "automation-review-state-9-100-1",
                expired,
              },
            ],
          };
        }
        return res;
      };
      return gh;
    };
    const runVerify = (expired) =>
      verifyReviewVerdict({
        gh: makePassGh(expired),
        eventName: "pull_request",
        prNumber: 9,
        headSha: SHA_A,
        options: reviewOptions({ exempt: true, "exempt-label": "test-exempt" }),
      });
    assert.equal(runVerify(false).verdict, "exempt");
    assert.throws(() => runVerify(true), /no pass artifact or configured verdict bot/u);
  });

  test("a newer passing workflow_dispatch run supersedes a green held pull_request run, but an older one cannot", () => {
    const actor = { type: "User", id: 666 };
    const makePairGh = (dispatchRunId) => {
      const heldPrRun = makeReviewRun(100, { event: "pull_request" });
      const passDispatchRun = makeReviewRun(dispatchRunId, {
        event: "workflow_dispatch",
        head_branch: "main",
        actor,
        triggering_actor: actor,
      });
      const routes = [
        ["event=workflow_dispatch", { workflow_runs: [passDispatchRun] }],
        [`head_sha=${SHA_A}`, { workflow_runs: [heldPrRun] }],
        ["check-suites/200/", { check_runs: [makeVerdictCheck(300)] }],
        ["git/ref/heads/main", { object: { sha: SHA_B } }],
        [`compare/${SHA_B}...${SHA_A}`, { status: "behind" }],
        [
          `check-suites/${dispatchRunId + 100}/`,
          {
            check_runs: [
              makeVerdictCheck(310),
              makeVerdictCheck(311, { name: "Verify Trigger / Verify Trigger" }),
            ],
          },
        ],
        [
          "runs/100/artifacts",
          {
            artifacts: [
              makeVerdictArtifact(100, 9),
              {
                ...makeVerdictArtifact(100, 9),
                id: 402,
                name: "automation-review-nonpass-state-9-100-1",
              },
            ],
          },
        ],
        [
          `runs/${dispatchRunId}/artifacts`,
          {
            artifacts: [
              makeVerdictArtifact(dispatchRunId, 9),
              {
                ...makeVerdictArtifact(dispatchRunId, 9),
                id: dispatchRunId + 401,
                name: "automation-pr-context-9-1",
              },
            ],
          },
        ],
        ["issues/9/comments", [makeVerdictComment(500, passMeta(SHA_A))]],
        [
          "pulls/9",
          { head: { sha: SHA_A, repo: { full_name: "acme/app" } }, user: { login: "alice" } },
        ],
      ];
      return {
        rest: (endpoint) => routes.find(([part]) => endpoint.includes(part))?.[1] ?? [],
        readArtifactFile: (_repo, id, member) => {
          if (member === "partition-summary.json") {
            return JSON.stringify({ pr_number: 9, head_sha: SHA_A, base_ref: "main" });
          }
          if (member !== "telemetry.jsonl") return "";
          return id === 400
            ? makeTelemetry({ runId: 100, attempt: 1, pr: 9, repo: "acme/app", ...HOLD_TELEMETRY })
            : makeTelemetry({ runId: dispatchRunId, attempt: 1, pr: 9, repo: "acme/app" });
        },
        sleep() {},
      };
    };
    const verifyPair = (dispatchRunId) =>
      verifyReviewVerdict({
        gh: makePairGh(dispatchRunId),
        eventName: "pull_request",
        prNumber: 9,
        headSha: SHA_A,
        options: reviewOptions(BOT_OPTIONS),
      });
    assert.equal(verifyPair(101).verdict, "pass");
    assert.throws(() => verifyPair(99), /telemetry artifact status: invalid/u);
  });
});
