"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const {
  FIELD_API_VERSION,
  HOLD_WORK_STATUS_OPTION,
  INFRA_ESCALATED_COOLDOWN_MS,
  INFRA_FIRST_COOLDOWN_MS,
  NEEDS_SPEC_WORK_STATUS_OPTION,
  RATE_LIMIT_COOLDOWN_MS,
  parseFailureMarkers,
  publishWork,
} = require("./publish.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const FIXED_NOW_MS = Date.parse("2026-12-10T01:00:00.000Z");

function makeHarness({
  currentWorkStatus = "agent-ready",
  existingComments = [],
  workStatusOptions = [
    { id: "IFSSO_agent_ready", name: "agent-ready" },
    { id: "IFSSO_needs_spec", name: "needs-spec" },
    { id: "IFSSO_needs_owner", name: "needs-owner-decision" },
  ],
} = {}) {
  const calls = [];
  const outputs = {};
  const warnings = [];
  const github = {
    paginate: async (fn, params) => {
      calls.push(["paginate", params]);
      const res = await fn(params);
      return res.data;
    },
    rest: {
      pulls: {
        list: async (args) => {
          calls.push(["pulls.list", args]);
          return { data: [] };
        },
        create: async (args) => {
          calls.push(["pulls.create", args]);
          return { data: { number: 888 } };
        },
      },
      issues: {
        listComments: async (args) => {
          calls.push(["issues.listComments", args]);
          return {
            data: existingComments.map((body, idx) => ({ id: idx + 1, body })),
          };
        },
        createComment: async (args) => {
          calls.push(["issues.createComment", args]);
          return { data: { id: 9001 } };
        },
        update: async (args) => {
          calls.push(["issues.update", args]);
          return { data: { number: args.issue_number, state: args.state } };
        },
      },
    },
    graphql: async (query, variables) => {
      calls.push(["graphql", query, variables]);
      return {
        repository: {
          issue: {
            id: "I_kwDO_issue_42",
            issueFieldValues: {
              nodes: currentWorkStatus
                ? [
                    {
                      name: currentWorkStatus,
                      field: { id: "IFSS_work_status", name: "Work status" },
                    },
                  ]
                : [],
            },
          },
          issueFields: {
            nodes: [
              {
                id: "IFSS_work_status",
                fullDatabaseId: "48484079",
                name: "Work status",
                options: workStatusOptions,
              },
            ],
          },
        },
      };
    },
    request: async (route, params) => {
      calls.push(["request", route, params]);
      return { data: [] };
    },
  };
  const core = {
    setOutput: (key, value) => {
      outputs[key] = value;
    },
    warning: (message) => {
      warnings.push(message);
    },
  };
  const context = {
    repo: { owner: "melodic-software", repo: "ci-workflows" },
    serverUrl: "https://github.com",
    runId: 5551234,
  };
  return { github, core, context, calls, outputs, warnings };
}

test("factory-work.yml runs publish-work unconditionally on selected issue failures and passes failure context", () => {
  const wf = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "factory-work.yml"),
      "utf8",
    ),
  );
  const publishJob = wf.jobs["publish-work"];
  assert.match(
    publishJob.if,
    /always\(\)\s*&&\s*!cancelled\(\)\s*&&\s*needs\.select-wip-slot\.outputs\.selected-issue != ''/u,
  );
  assert.doesNotMatch(publishJob.if, /structured-output-artifact/u);
  assert.doesNotMatch(publishJob.if, /push-work\.result == 'success'/u);

  const mintStep = publishJob.steps.find((s) => s.id === "mint");
  assert.match(mintStep.if, /needs\.push-work\.result == 'success'/u);

  const publishStep = publishJob.steps.find((s) => s.id === "publish");
  assert.equal(
    publishStep.with["resolve-outcome"],
    `\${{ needs.resolve-issue.outputs.outcome || needs.resolve-issue.result }}`,
  );
  assert.equal(
    publishStep.with["resolve-failure-class"],
    `\${{ needs.resolve-issue.outputs.failure-class || needs.resolve-issue.outputs.lane-class }}`,
  );
  assert.equal(
    publishStep.with["push-work-result"],
    `\${{ needs.push-work.result }}`,
  );
});

test("max-turns transitions Work status to needs-spec on first failure (attempt 1) and posts split marker", async () => {
  const tmp = makeTemporaryDirectory("publish-max-turns-");
  const summaryPayload = path.join(tmp, "summary.json");
  const h = makeHarness();

  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PUSH_WORK_RESULT: "skipped",
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.status, "needs-spec");
  assert.equal(res.issueAction, "escalated-needs-spec");
  assert.equal(h.outputs["work-status"], "needs-spec");

  const restIdx = h.calls.findIndex(([name]) => name === "request");
  const commentIdx = h.calls.findIndex(
    ([name]) => name === "issues.createComment",
  );
  assert.ok(restIdx >= 0 && commentIdx > restIdx);
  assert.deepEqual(h.calls[restIdx][2], {
    owner: "melodic-software",
    repo: "ci-workflows",
    issue_number: 42,
    headers: { "X-GitHub-Api-Version": FIELD_API_VERSION },
    issue_field_values: [
      { field_id: 48484079, value: NEEDS_SPEC_WORK_STATUS_OPTION },
    ],
  });

  const commentBody = h.calls[commentIdx][1].body;
  assert.match(
    commentBody,
    /^<!-- factory-work-failure class=max-turns attempt=1 -->\n/u,
  );
  assert.match(commentBody, /maxTurns/u);
  assert.match(commentBody, /needs-spec/u);
  assert.doesNotMatch(commentBody, /\u2014/u);
});

test("push-work failure ignores structured artifact, records 30m cooldown on attempt 1, and escalates with 2h cooldown on attempt 2", async () => {
  const tmp = makeTemporaryDirectory("publish-push-fail-");
  const artifactName = "work-output.json";
  fs.writeFileSync(
    path.join(tmp, artifactName),
    JSON.stringify({ status: "ready", summary: "Patch ready" }),
    "utf8",
  );

  const first = makeHarness();
  const res1 = await publishWork({
    github: first.github,
    context: first.context,
    core: first.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "success",
      RESOLVE_FAILURE_CLASS: "",
      PUSH_WORK_RESULT: "failure",
      SUMMARY_PAYLOAD: path.join(tmp, "summary-1.json"),
    },
  });

  const expectedFirstNextAfter = new Date(
    FIXED_NOW_MS + INFRA_FIRST_COOLDOWN_MS,
  ).toISOString();
  assert.equal(res1.status, "failed");
  assert.equal(res1.issueAction, "recorded-failure-cooldown");
  assert.equal(
    first.calls.some(([name]) => name === "pulls.create"),
    false,
    "push-work failure must never open a PR",
  );
  assert.equal(
    first.calls.some(([name]) => name === "request"),
    false,
    "attempt 1 must not transition Work status yet",
  );
  const firstComment = first.calls.find(
    ([name]) => name === "issues.createComment",
  )[1].body;
  assert.match(
    firstComment,
    new RegExp(
      `^<!-- factory-work-failure class=push-work attempt=1 next-after=${expectedFirstNextAfter.replaceAll(".", "\\.")} -->\\n`,
      "u",
    ),
  );

  const second = makeHarness({ existingComments: [firstComment] });
  const res2 = await publishWork({
    github: second.github,
    context: second.context,
    core: second.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "success",
      RESOLVE_FAILURE_CLASS: "",
      PUSH_WORK_RESULT: "failure",
      SUMMARY_PAYLOAD: path.join(tmp, "summary-2.json"),
    },
  });

  const expectedSecondNextAfter = new Date(
    FIXED_NOW_MS + INFRA_ESCALATED_COOLDOWN_MS,
  ).toISOString();
  assert.equal(res2.status, "needs-human");
  assert.equal(res2.issueAction, "escalated-needs-owner-decision");
  const restCall = second.calls.find(([name]) => name === "request");
  assert.ok(restCall, "attempt 2 must transition Work status");
  assert.deepEqual(restCall[2].issue_field_values, [
    { field_id: 48484079, value: HOLD_WORK_STATUS_OPTION },
  ]);
  const secondComment = second.calls.find(
    ([name]) => name === "issues.createComment",
  )[1].body;
  assert.match(
    secondComment,
    new RegExp(
      `^<!-- factory-work-failure class=push-work attempt=2 next-after=${expectedSecondNextAfter.replaceAll(".", "\\.")} -->\\n`,
      "u",
    ),
  );
  assert.match(secondComment, /needs-owner-decision/u);
});

test("rate-limit posts 15m cooldown marker without changing Work status and does not burn infra retry attempts", async () => {
  const tmp = makeTemporaryDirectory("publish-rate-limit-");
  const hRate = makeHarness();

  const rateRes = await publishWork({
    github: hRate.github,
    context: hRate.context,
    core: hRate.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "rate-limit",
      PUSH_WORK_RESULT: "skipped",
      SUMMARY_PAYLOAD: path.join(tmp, "summary-rl.json"),
    },
  });

  const expectedRateNextAfter = new Date(
    FIXED_NOW_MS + RATE_LIMIT_COOLDOWN_MS,
  ).toISOString();
  assert.equal(rateRes.status, "rate-limited");
  assert.equal(rateRes.issueAction, "recorded-rate-limit-cooldown");
  assert.equal(
    hRate.calls.some(([name]) => name === "request" || name === "graphql"),
    false,
    "rate-limit must not modify Work status",
  );
  const rlComment = hRate.calls.find(
    ([name]) => name === "issues.createComment",
  )[1].body;
  assert.match(
    rlComment,
    new RegExp(
      `^<!-- factory-work-failure class=rate-limit next-after=${expectedRateNextAfter.replaceAll(".", "\\.")} -->\\n`,
      "u",
    ),
  );

  const hInfra = makeHarness({ existingComments: [rlComment, rlComment] });
  const infraRes = await publishWork({
    github: hInfra.github,
    context: hInfra.context,
    core: hInfra.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "other",
      PUSH_WORK_RESULT: "skipped",
      SUMMARY_PAYLOAD: path.join(tmp, "summary-infra.json"),
    },
  });

  assert.equal(infraRes.status, "failed");
  assert.equal(infraRes.issueAction, "recorded-failure-cooldown");
  assert.equal(
    hInfra.calls.some(([name]) => name === "request"),
    false,
  );
  const infraComment = hInfra.calls.find(
    ([name]) => name === "issues.createComment",
  )[1].body;
  assert.match(
    infraComment,
    /^<!-- factory-work-failure class=other attempt=1 next-after=2026-12-10T01:30:00\.000Z -->\n/u,
  );
});

test("resolve-outcome=skipped with no artifact skips cleanly without posting failure comments", async () => {
  const tmp = makeTemporaryDirectory("publish-skipped-");
  const h = makeHarness();

  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "skipped",
      RESOLVE_FAILURE_CLASS: "",
      PUSH_WORK_RESULT: "skipped",
      SUMMARY_PAYLOAD: path.join(tmp, "summary.json"),
    },
  });

  assert.equal(res.status, "skipped");
  assert.equal(res.issueAction, "none");
  assert.deepEqual(h.calls, []);
});

test("missing needs-spec option warns gracefully and still posts max-turns marker comment", async () => {
  const tmp = makeTemporaryDirectory("publish-missing-needs-spec-");
  const h = makeHarness({
    workStatusOptions: [
      { id: "IFSSO_agent_ready", name: "agent-ready" },
      { id: "IFSSO_needs_owner", name: "needs-owner-decision" },
    ],
  });

  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PUSH_WORK_RESULT: "skipped",
    },
  });

  assert.equal(res.status, "needs-spec");
  assert.equal(res.issueAction, "escalated-work-status-missing");
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /needs-spec/u);
  const comment = h.calls.find(([name]) => name === "issues.createComment")[1]
    .body;
  assert.match(
    comment,
    /^<!-- factory-work-failure class=max-turns attempt=1 -->\n/u,
  );
  assert.deepEqual(parseFailureMarkers([comment]), [
    { failureClass: "max-turns", attempt: 1, nextAfter: "" },
  ]);
});

test("Work status transition throw still posts failure marker comment for both max-turns and attempt 2 escalation", async () => {
  const tmp = makeTemporaryDirectory("publish-transition-error-");

  const makeFailingGraphqlHarness = (existingComments = []) => {
    const h = makeHarness({ existingComments });
    h.github.graphql = async (query, variables) => {
      h.calls.push(["graphql", query, variables]);
      throw new Error("GraphQL 502 Bad Gateway");
    };
    return h;
  };

  const hMaxTurns = makeFailingGraphqlHarness();
  const resMaxTurns = await publishWork({
    github: hMaxTurns.github,
    context: hMaxTurns.context,
    core: hMaxTurns.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PUSH_WORK_RESULT: "skipped",
    },
  });
  assert.equal(resMaxTurns.status, "needs-spec");
  assert.equal(resMaxTurns.issueAction, "escalated-work-status-error");
  assert.equal(hMaxTurns.warnings.length, 1);
  assert.match(hMaxTurns.warnings[0], /GraphQL 502 Bad Gateway/u);
  const maxTurnsComment = hMaxTurns.calls.find(
    ([name]) => name === "issues.createComment",
  )?.[1]?.body;
  assert.ok(
    maxTurnsComment,
    "expected max-turns comment even when transition throws",
  );
  assert.match(
    maxTurnsComment,
    /^<!-- factory-work-failure class=max-turns attempt=1 -->\n/u,
  );
  assert.match(maxTurnsComment, /due to an API error/u);

  const hInfra = makeFailingGraphqlHarness([
    "<!-- factory-work-failure class=push-work attempt=1 next-after=2026-12-10T00:00:00.000Z -->",
  ]);
  const resInfra = await publishWork({
    github: hInfra.github,
    context: hInfra.context,
    core: hInfra.core,
    now: () => FIXED_NOW_MS,
    env: {
      SELECTED_ISSUE: "42",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      RESOLVE_OUTCOME: "success",
      RESOLVE_FAILURE_CLASS: "",
      PUSH_WORK_RESULT: "failure",
    },
  });
  assert.equal(resInfra.status, "needs-human");
  assert.equal(resInfra.issueAction, "escalated-work-status-error");
  assert.equal(hInfra.warnings.length, 1);
  assert.match(hInfra.warnings[0], /GraphQL 502 Bad Gateway/u);
  const infraComment = hInfra.calls.find(
    ([name]) => name === "issues.createComment",
  )?.[1]?.body;
  assert.ok(
    infraComment,
    "expected attempt-2 failure comment even when transition throws",
  );
  assert.match(
    infraComment,
    /^<!-- factory-work-failure class=push-work attempt=2 next-after=2026-12-10T03:00:00\.000Z -->\n/u,
  );
});
