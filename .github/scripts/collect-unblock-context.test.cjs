"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  PR_UNBLOCK_CONTEXT_QUERY,
  baseBotLogin,
  collectFailingChecks,
  collectMergeGroupFailingChecks,
  collectUnblockContext,
  countPushedRounds,
  decodeLogPayload,
  filterUnresolvedThreads,
  inferPipelineOutcome,
  isTrustedFeedback,
  isTrustedMarker,
  parseConfiguredBots,
  selectLatestChangesRequestedReviews,
} = require("../actions/collect-unblock-context/collect.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SHA_A = "a".repeat(40);

test("collectUnblockContext short-circuits fail-closed on non-positive or non-integer PR_NUMBER without API calls", async () => {
  const dir = makeTemporaryDirectory("collect-unblock-invalid-pr-");
  for (const badPr of ["", "0", "-5", "abc", "NaN"]) {
    const payloadFile = path.join(dir, `payload-${badPr || "empty"}.json`);
    let apiCalled = false;
    const outputs = {};
    await collectUnblockContext({
      github: {
        graphql: async () => {
          apiCalled = true;
          throw new Error("graphql should not be called");
        },
        paginate: async () => {
          apiCalled = true;
          throw new Error("paginate should not be called");
        },
        rest: {},
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        info: () => {},
      },
      env: {
        PR_NUMBER: badPr,
        EVAL_PAYLOAD_FILE: payloadFile,
      },
    });

    assert.equal(apiCalled, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(payloadFile, "utf8")), {
      unblockEnabled: false,
    });
    assert.deepEqual(outputs, {
      "head-sha": "",
      "head-ref": "",
      "base-ref": "",
    });
  }
});

test("parseConfiguredBots, isTrustedMarker, and isTrustedFeedback enforce strict bot and association boundaries", () => {
  assert.equal(baseBotLogin("Cursor-Bugbot[bot]"), "cursor-bugbot");
  assert.deepEqual(
    [...parseConfiguredBots('["Cursor-Bugbot[bot]", "", "claude"]')],
    ["cursor-bugbot", "claude"],
  );
  assert.deepEqual([...parseConfiguredBots("{malformed")], []);
  assert.deepEqual([...parseConfiguredBots('"not-an-array"')], []);

  assert.equal(
    isTrustedMarker({ user: { type: "Bot", login: "github-actions[bot]" } }),
    true,
  );
  assert.equal(
    isTrustedMarker({
      user: { type: "Bot", login: "melodic-automation-lanes[bot]" },
    }),
    true,
  );
  assert.equal(
    isTrustedMarker({ user: { type: "User", login: "github-actions[bot]" } }),
    false,
  );
  assert.equal(
    isTrustedMarker({ user: { type: "Bot", login: "untrusted-bot[bot]" } }),
    false,
  );

  const feedbackBots = new Set(["github-actions", "cursor-bugbot"]);
  assert.equal(
    isTrustedFeedback({
      login: "external-user",
      isBot: false,
      association: "CONTRIBUTOR",
      feedbackBots,
    }),
    false,
  );
  assert.equal(
    isTrustedFeedback({
      login: "maintainer",
      isBot: false,
      association: "COLLABORATOR",
      feedbackBots,
    }),
    true,
  );
  assert.equal(
    isTrustedFeedback({
      login: "cursor-bugbot[bot]",
      isBot: true,
      association: "NONE",
      feedbackBots,
    }),
    true,
  );
  assert.equal(
    isTrustedFeedback({
      login: "cursor-bugbot[bot]",
      isBot: false,
      association: "NONE",
      feedbackBots,
    }),
    false,
  );
});

test("filterUnresolvedThreads marks autoResolvable only for configured bots and excludes resolved or untrusted threads", () => {
  const configuredBots = new Set(["cursor-bugbot"]);
  const feedbackBots = new Set(["github-actions", "cursor-bugbot"]);
  const threads = filterUnresolvedThreads(
    [
      {
        id: "T_resolved",
        isResolved: true,
        path: "a.ts",
        line: 1,
        comments: {
          nodes: [
            {
              author: { __typename: "Bot", login: "cursor-bugbot[bot]" },
              authorAssociation: "NONE",
              body: "already fixed",
            },
          ],
        },
      },
      {
        id: "T_configured_bot",
        isResolved: false,
        path: "b.ts",
        line: 10,
        comments: {
          nodes: [
            {
              author: { __typename: "Bot", login: "cursor-bugbot[bot]" },
              authorAssociation: "NONE",
              body: "null deref",
            },
          ],
        },
      },
      {
        id: "T_marker_only_bot",
        isResolved: false,
        path: "c.ts",
        line: 12,
        comments: {
          nodes: [
            {
              author: { __typename: "Bot", login: "github-actions[bot]" },
              authorAssociation: "NONE",
              body: "workflow notice",
            },
          ],
        },
      },
      {
        id: "T_owner",
        isResolved: false,
        path: "d.ts",
        line: 20,
        comments: {
          nodes: [
            {
              author: { __typename: "User", login: "owner-user" },
              authorAssociation: "OWNER",
              body: "rename variable",
            },
          ],
        },
      },
      {
        id: "T_external",
        isResolved: false,
        path: "e.ts",
        line: 30,
        comments: {
          nodes: [
            {
              author: { __typename: "User", login: "driveby" },
              authorAssociation: "NONE",
              body: "untrusted",
            },
          ],
        },
      },
    ],
    { configuredBots, feedbackBots },
  );

  assert.deepEqual(
    threads.map((t) => [t.id, t.authorIsBot, t.autoResolvable]),
    [
      ["T_configured_bot", true, true],
      ["T_marker_only_bot", true, false],
      ["T_owner", false, false],
    ],
  );
});

test("filterUnresolvedThreads never lets the lane close our own bots' threads", () => {
  const configuredBots = new Set(["github-actions"]);
  const comment = {
    author: { __typename: "Bot", login: "github-actions" },
    body: "workflow notice",
  };
  const [thread] = filterUnresolvedThreads(
    [{ id: "T_1", isResolved: false, comments: { nodes: [comment] } }],
    { configuredBots, feedbackBots: configuredBots },
  );
  assert.equal(thread.autoResolvable, false);
});

test("selectLatestChangesRequestedReviews keeps only active trusted changes-requested reviews and caps at 5", () => {
  const feedbackBots = new Set(["github-actions"]);
  const findings = selectLatestChangesRequestedReviews(
    [
      {
        user: { id: 1, login: "alice", type: "User" },
        author_association: "OWNER",
        state: "CHANGES_REQUESTED",
        body: "Old request later approved",
      },
      {
        user: { id: 1, login: "alice", type: "User" },
        author_association: "OWNER",
        state: "APPROVED",
        body: "LGTM",
      },
      {
        user: { id: 2, login: "bob", type: "User" },
        author_association: "MEMBER",
        state: "CHANGES_REQUESTED",
        body: "Dismissed later",
      },
      {
        user: { id: 2, login: "bob", type: "User" },
        author_association: "MEMBER",
        state: "DISMISSED",
        body: "",
      },
      {
        user: { id: 3, login: "stranger", type: "User" },
        author_association: "NONE",
        state: "CHANGES_REQUESTED",
        body: "Untrusted review",
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        user: { id: 10 + i, login: `member-${i}`, type: "User" },
        author_association: "MEMBER",
        state: "CHANGES_REQUESTED",
        body: `Finding ${i + 1}`,
      })),
    ],
    feedbackBots,
  );

  assert.deepEqual(findings, [
    { severity: "changes-requested", message: "Finding 2" },
    { severity: "changes-requested", message: "Finding 3" },
    { severity: "changes-requested", message: "Finding 4" },
    { severity: "changes-requested", message: "Finding 5" },
    { severity: "changes-requested", message: "Finding 6" },
  ]);
});

test("decodeLogPayload and inferPipelineOutcome handle all payload types and fallback precedence", () => {
  assert.equal(decodeLogPayload("plain"), "plain");
  assert.equal(decodeLogPayload(Buffer.from("buf-log", "utf8")), "buf-log");
  const ab = new TextEncoder().encode("ab-log").buffer;
  assert.equal(decodeLogPayload(ab), "ab-log");
  assert.equal(decodeLogPayload(null), "");

  assert.equal(
    inferPipelineOutcome({
      inputPipelineOutcome: " HOLD ",
      failingChecks: [{ name: "Automation PR Pipeline" }],
      reviewFindings: [],
    }),
    "hold",
  );
  assert.equal(
    inferPipelineOutcome({
      inputPipelineOutcome: "",
      failingChecks: [{ name: "Automation PR Pipeline" }],
      reviewFindings: [],
    }),
    "fail",
  );
  assert.equal(
    inferPipelineOutcome({
      inputPipelineOutcome: "",
      failingChecks: [{ name: "Unit Tests" }],
      reviewFindings: [{ severity: "changes-requested", message: "fix" }],
    }),
    "hold",
  );
  assert.equal(
    inferPipelineOutcome({
      inputPipelineOutcome: "",
      failingChecks: [{ name: "Unit Tests" }],
      reviewFindings: [],
    }),
    "pass",
  );
});

test("collectUnblockContext truncates 64KB logs, tolerates annotation/log errors, and skips logs when annotations >= 200 chars", async () => {
  const dir = makeTemporaryDirectory("collect-unblock-enrichment-");
  const payloadFile = path.join(dir, "unblock-eval.json");
  const infoMessages = [];
  const logCalls = [];
  const bigLog = `${"x".repeat(70000)}TAIL_MARKER`;

  const github = {
    graphql: async () => ({
      repository: {
        pullRequest: {
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: SHA_A,
          headRefName: "feat/unblock",
          baseRefName: "main",
          headRepository: { nameWithOwner: "acme/demo" },
          baseRepository: { nameWithOwner: "acme/demo" },
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "bug" }],
          },
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  messageHeadline: "fix(unblock): remediate PR #42 failures",
                  author: { user: { login: "melodic-automation-lanes[bot]" } },
                },
              },
            ],
          },
        },
      },
    }),
    paginate: async (fn) => {
      if (fn === github.rest.issues.listComments) {
        return [
          {
            user: { type: "Bot", login: "github-actions[bot]" },
            body: "<!-- automation-unblock-round: 1 -->",
          },
          {
            user: { type: "User", login: "attacker" },
            body: "<!-- automation-unblock-round: 99 -->",
          },
        ];
      }
      return [];
    },
    rest: {
      issues: { listComments: async () => ({ data: [] }) },
      pulls: { listReviews: async () => ({ data: [] }) },
      checks: {
        listForRef: async () => ({
          data: {
            check_runs: [
              {
                id: 101,
                name: "Big Log Check",
                conclusion: "failure",
                app: { slug: "github-actions" },
                details_url:
                  "https://github.com/acme/demo/actions/runs/1/job/501",
                output: { title: "", summary: "" },
              },
              {
                id: 102,
                name: "Rich Annotation Check",
                conclusion: "timed_out",
                app: { slug: "github-actions" },
                details_url:
                  "https://github.com/acme/demo/actions/runs/1/job/502",
                output: { title: "", summary: "" },
              },
              {
                id: 103,
                name: "Erroring API Check",
                conclusion: "action_required",
                app: { slug: "github-actions" },
                details_url:
                  "https://github.com/acme/demo/actions/runs/1/job/503",
                output: { title: "", summary: "" },
              },
              {
                id: 104,
                name: "Passing Check",
                conclusion: "success",
                app: { slug: "github-actions" },
                output: { title: "", summary: "" },
              },
            ],
          },
        }),
        listAnnotations: async ({ check_run_id }) => {
          if (check_run_id === 102) {
            return {
              data: [{ annotation_level: "failure", message: "A".repeat(250) }],
            };
          }
          if (check_run_id === 103) {
            throw new Error("annotations forbidden");
          }
          return { data: [] };
        },
      },
      actions: {
        downloadJobLogsForWorkflowRun: async ({ job_id }) => {
          logCalls.push(job_id);
          if (job_id === 503) {
            throw new Error("log expired");
          }
          return { data: Buffer.from(bigLog, "utf8") };
        },
      },
    },
  };

  await collectUnblockContext({
    github,
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: () => {},
      info: (msg) => infoMessages.push(msg),
    },
    env: {
      PR_NUMBER: "42",
      UNBLOCK_ENABLED: "true",
      REVIEWERS_TRUSTED_BOTS: "[]",
      MAX_ROUNDS: "4",
      INPUT_PIPELINE_OUTCOME: "",
      TRIGGER_EVENT: "workflow_dispatch",
      EVAL_PAYLOAD_FILE: payloadFile,
    },
  });

  const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.equal(payload.maxRounds, 4);
  assert.equal(payload.pushedUnblockRounds, 1);
  assert.deepEqual(payload.labels, ["bug"]);
  assert.equal(payload.comments.length, 1);
  assert.equal(payload.failingChecks.length, 3);
  assert.equal(payload.failingChecks[0].rawLog.length, 65536);
  assert.equal(payload.failingChecks[0].rawLog.endsWith("TAIL_MARKER"), true);
  assert.deepEqual(logCalls, [501, 503]);
  assert.equal(infoMessages.length, 2);
});

test("collect-unblock-context composite action stays thin, env-bound, and free of parent traversals", () => {
  const wfPath = path.join(
    REPO_ROOT,
    ".github",
    "workflows",
    "unblock-pull-request.yml",
  );
  const actionPath = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "collect-unblock-context",
    "action.yml",
  );
  const scriptPath = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "collect-unblock-context",
    "collect.cjs",
  );

  const wfDoc = parseWorkflow(fs.readFileSync(wfPath, "utf8"));
  const fetchStep = wfDoc.jobs["resolve-unblock"].steps.find(
    (s) => s.id === "collect",
  );
  assert.equal(fetchStep?.uses, "$/.github/actions/collect-unblock-context");
  assert.equal(fetchStep?.with?.script, undefined);

  const actionDoc = parseWorkflow(fs.readFileSync(actionPath, "utf8"));
  const collectStep = actionDoc.runs.steps.find((s) => s.id === "collect");
  const scriptLines = String(collectStep?.with?.script || "")
    .trim()
    .split("\n");
  assert.ok(scriptLines.length <= 5, "wrapper script must remain thin");
  assert.doesNotMatch(
    String(collectStep?.with?.script || ""),
    /\$\{\{/u,
    "wrapper script must not interpolate workflow expressions",
  );

  const collectSource = fs.readFileSync(scriptPath, "utf8");
  assert.doesNotMatch(
    collectSource,
    /\.\.\//u,
    "collect.cjs must not contain parent directory traversals",
  );
});

test("countPushedRounds counts only commits the automation bots pushed for unblock rounds", () => {
  const commit = (login, messageHeadline) => ({
    commit: { messageHeadline, author: { user: login ? { login } : null } },
  });
  const bot = "melodic-automation-lanes[bot]";
  const pushStep = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  ).jobs["push-unblock"].steps.find(({ id }) => id === "push");
  const headlineFor = (number) =>
    pushStep.with["commit-headline"].replace(
      `\${{ inputs.pr-number }}`,
      String(number),
    );
  const headline = headlineFor(42);
  assert.equal(
    countPushedRounds(
      [
        commit(bot, headline),
        commit("github-actions", headline),
        commit(bot, headlineFor(4)),
        commit(bot, headlineFor(421)),
        commit(bot, "chore: merge main"),
        commit("someone", headline),
        commit(null, headline),
      ],
      42,
    ),
    2,
  );
  assert.equal(countPushedRounds(undefined, 42), 0);
});

test("collectFailingChecks drops notice annotations and still fetches the job log", async () => {
  const logCalls = [];
  const warning = { annotation_level: "warning", message: "W".repeat(250) };
  const failure = {
    annotation_level: "failure",
    message: "Process completed with exit code 1.",
  };
  const github = {
    rest: {
      checks: {
        listForRef: async () => ({
          data: {
            check_runs: [
              {
                id: 101,
                name: "Lint Repo",
                conclusion: "failure",
                app: { slug: "github-actions" },
                details_url:
                  "https://github.com/acme/demo/actions/runs/1/job/501",
                output: {},
              },
            ],
          },
        }),
        listAnnotations: async () => ({
          data: [
            { annotation_level: "notice", message: "B".repeat(250) },
            warning,
            failure,
          ],
        }),
      },
      actions: {
        downloadJobLogsForWorkflowRun: async ({ job_id }) => {
          logCalls.push(job_id);
          return { data: "##[error]src/a.ts: unused import" };
        },
      },
    },
  };
  const [check] = await collectFailingChecks({
    github,
    repo: { owner: "acme", repo: "demo" },
    core: { info: () => {} },
    headSha: SHA_A,
  });
  assert.deepEqual(check.annotations, [warning, failure]);
  assert.deepEqual(logCalls, [501]);
  assert.match(check.rawLog, /unused import/u);
});

test("collectFailingChecks keeps notice annotations from apps other than GitHub Actions", async () => {
  const notice = { annotation_level: "notice", message: "Scan found 2 issues" };
  const github = {
    rest: {
      checks: {
        listForRef: async () => ({
          data: {
            check_runs: [
              {
                id: 102,
                name: "Scanner",
                conclusion: "failure",
                app: { slug: "acme-scanner" },
                output: {},
              },
            ],
          },
        }),
        listAnnotations: async () => ({ data: [notice] }),
      },
    },
  };
  const [check] = await collectFailingChecks({
    github,
    repo: { owner: "acme", repo: "demo" },
    core: { info: () => {} },
    headSha: SHA_A,
  });
  assert.deepEqual(check.annotations, [notice]);
});

test("collectUnblockContext unpacks OPTIONS_JSON for reduced action surface", async () => {
  const dir = makeTemporaryDirectory("unblock-opts-");
  try {
    const payloadFile = path.join(dir, "eval.json");
    const github = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            headRefOid: SHA_A,
            headRefName: "feat/demo",
            baseRefName: "main",
            headRepository: { nameWithOwner: "acme/demo" },
            baseRepository: { nameWithOwner: "acme/demo" },
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
        pulls: { listReviews: async () => ({ data: [] }) },
      },
    };
    await collectUnblockContext({
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { info: () => {}, setOutput: () => {} },
      env: {
        PR_NUMBER: "42",
        EVAL_PAYLOAD_FILE: payloadFile,
        OPTIONS_JSON: JSON.stringify({
          "unblock-enabled": "true",
          "max-rounds": "5",
          "pipeline-outcome": "changes-requested",
          "trigger-event": "workflow_dispatch",
          "reviewers-trusted-bots": '["coderabbitai"]',
        }),
      },
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.unblockEnabled, true);
    assert.equal(payload.maxRounds, 5);
    assert.equal(payload.pipelineOutcome, "changes-requested");
    assert.equal(payload.triggerEvent, "workflow_dispatch");
    assert.deepEqual(payload.configuredReviewerBots, ["coderabbitai"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR_UNBLOCK_CONTEXT_QUERY queries mergeable/mergeStateStatus and collectUnblockContext falls back to merge_group checks via failedHeadSha", async () => {
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bmergeable\b/u);
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bmergeStateStatus\b/u);

  const dir = makeTemporaryDirectory("unblock-merge-group-sha-");
  const failedHeadSha = "b".repeat(40);
  const mergeGroupBaseSha = "c".repeat(40);
  const listForRefCalls = [];
  let listJobsCalled = false;
  try {
    const payloadFile = path.join(dir, "eval.json");
    const github = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            headRefOid: SHA_A,
            headRefName: "feat/queue-pr",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "BEHIND",
            headRepository: { nameWithOwner: "acme/demo" },
            baseRepository: { nameWithOwner: "acme/demo" },
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        checks: {
          listForRef: async ({ ref }) => {
            listForRefCalls.push(ref);
            if (ref === SHA_A) {
              return {
                data: {
                  check_runs: [
                    { id: 1, name: "Unit Tests", conclusion: "success" },
                  ],
                },
              };
            }
            if (ref === failedHeadSha) {
              return {
                data: {
                  check_runs: [
                    {
                      id: 901,
                      name: "Queue Integration",
                      conclusion: "failure",
                      app: { slug: "github-actions" },
                      details_url:
                        "https://github.com/acme/demo/actions/runs/500/job/701",
                      output: { title: "", summary: "" },
                    },
                  ],
                },
              };
            }
            return { data: { check_runs: [] } };
          },
          listAnnotations: async () => ({
            data: [
              { annotation_level: "failure", message: "Merge conflict in API" },
            ],
          }),
        },
        actions: {
          listJobsForWorkflowRun: async () => {
            listJobsCalled = true;
            return { data: { jobs: [] } };
          },
          downloadJobLogsForWorkflowRun: async () => ({
            data: "##[error]Queue integration failed against main",
          }),
        },
      },
    };

    await collectUnblockContext({
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { info: () => {}, setOutput: () => {} },
      env: {
        PR_NUMBER: "22430",
        EVAL_PAYLOAD_FILE: payloadFile,
        OPTIONS_JSON: JSON.stringify({
          "unblock-enabled": "true",
          "trigger-event": "merge_group",
          "failed-run-id": "50079927212",
          "failed-head-sha": failedHeadSha,
          "merge-group-base-sha": mergeGroupBaseSha,
          "stale-base-sync": "merge",
          "conflict-action": "escalate",
        }),
      },
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(listForRefCalls, [SHA_A, failedHeadSha]);
    assert.equal(listJobsCalled, false);
    assert.equal(payload.mergeable, "MERGEABLE");
    assert.equal(payload.mergeStateStatus, "BEHIND");
    assert.equal(payload.triggerEvent, "merge_group");
    assert.equal(payload.failedRunId, "50079927212");
    assert.equal(payload.failedHeadSha, failedHeadSha);
    assert.equal(payload.mergeGroupBaseSha, mergeGroupBaseSha);
    assert.equal(payload.staleBaseSync, "merge");
    assert.equal(payload.conflictAction, "escalate");
    assert.equal(payload.ciStatusFailed, true);
    assert.equal(payload.failingChecks.length, 1);
    assert.equal(payload.failingChecks[0].name, "Queue Integration");
    assert.equal(payload.failingChecks[0].source, "merge_group");
    assert.match(payload.failingChecks[0].rawLog, /Queue integration failed/u);
    assert.equal(payload.failingChecks[0].annotations.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("collectMergeGroupFailingChecks falls back to failedRunId workflow jobs when failedHeadSha lookup fails or is empty", async () => {
  const infoMessages = [];
  const failedHeadSha = "d".repeat(40);
  const github = {
    rest: {
      checks: {
        listForRef: async () => {
          throw new Error("No commit found for SHA");
        },
        listAnnotations: async () => ({ data: [] }),
      },
      actions: {
        listJobsForWorkflowRun: async ({ run_id }) => {
          assert.equal(run_id, 50079927212);
          return {
            data: {
              jobs: [
                {
                  id: 801,
                  name: "Passing Job",
                  conclusion: "success",
                  html_url:
                    "https://github.com/acme/demo/actions/runs/50079927212/job/801",
                },
                {
                  id: 802,
                  name: "Contract Suite",
                  conclusion: "failure",
                  html_url:
                    "https://github.com/acme/demo/actions/runs/50079927212/job/802",
                  steps: [
                    { name: "Checkout", conclusion: "success" },
                    { name: "Run contract tests", conclusion: "failure" },
                  ],
                },
              ],
            },
          };
        },
        downloadJobLogsForWorkflowRun: async () => {
          throw new Error("log expired");
        },
      },
    },
  };

  const checks = await collectMergeGroupFailingChecks({
    github,
    repo: { owner: "acme", repo: "demo" },
    core: { info: (msg) => infoMessages.push(msg) },
    headSha: SHA_A,
    failedHeadSha,
    failedRunId: "50079927212",
  });

  assert.equal(checks.length, 1);
  assert.equal(checks[0].name, "Contract Suite");
  assert.equal(checks[0].source, "merge_group");
  assert.equal(checks[0].excerpt, "Failed steps: Run contract tests");
  assert.equal(infoMessages.length, 2);
});

test("collectUnblockContext skips merge_group fallback when PR-head checks already have failures", async () => {
  const dir = makeTemporaryDirectory("unblock-pr-head-wins-");
  const failedHeadSha = "e".repeat(40);
  const listForRefCalls = [];
  try {
    const payloadFile = path.join(dir, "eval.json");
    const github = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            headRefOid: SHA_A,
            headRefName: "feat/demo",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "UNSTABLE",
            headRepository: { nameWithOwner: "acme/demo" },
            baseRepository: { nameWithOwner: "acme/demo" },
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        checks: {
          listForRef: async ({ ref }) => {
            listForRefCalls.push(ref);
            return {
              data: {
                check_runs: [
                  {
                    id: 201,
                    name: "PR Unit Test",
                    conclusion: "failure",
                    output: { title: "1 failed", summary: "unit test failed" },
                  },
                ],
              },
            };
          },
        },
      },
    };

    await collectUnblockContext({
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { info: () => {}, setOutput: () => {} },
      env: {
        PR_NUMBER: "42",
        EVAL_PAYLOAD_FILE: payloadFile,
        OPTIONS_JSON: JSON.stringify({
          "unblock-enabled": "true",
          "trigger-event": "merge_group",
          "failed-head-sha": failedHeadSha,
          "failed-run-id": "999",
        }),
      },
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(listForRefCalls, [SHA_A]);
    assert.equal(payload.failingChecks.length, 1);
    assert.equal(payload.failingChecks[0].name, "PR Unit Test");
    assert.equal(payload.failingChecks[0].source, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("collectMergeGroupFailingChecks rejects malformed ids/shas and preserves failed-step excerpt when logs expire alongside annotations", async () => {
  let listForRefCalled = false;
  let listJobsCalled = false;
  const malformedChecks = await collectMergeGroupFailingChecks({
    github: {
      rest: {
        checks: {
          listForRef: async () => {
            listForRefCalled = true;
            return { data: { check_runs: [] } };
          },
        },
        actions: {
          listJobsForWorkflowRun: async () => {
            listJobsCalled = true;
            return { data: { jobs: [] } };
          },
        },
      },
    },
    repo: { owner: "acme", repo: "demo" },
    core: { info: () => {} },
    headSha: SHA_A,
    failedHeadSha: "not-a-valid-sha",
    failedRunId: "50079927212abc",
  });
  assert.deepEqual(malformedChecks, []);
  assert.equal(listForRefCalled, false);
  assert.equal(listJobsCalled, false);

  const checksWithAnnotations = await collectMergeGroupFailingChecks({
    github: {
      rest: {
        checks: {
          listAnnotations: async () => ({
            data: [
              {
                annotation_level: "failure",
                message: "Process completed with exit code 1.",
              },
            ],
          }),
        },
        actions: {
          listJobsForWorkflowRun: async () => ({
            data: {
              jobs: [
                {
                  id: 902,
                  name: "Queue Check",
                  conclusion: "failure",
                  html_url:
                    "https://github.com/acme/demo/actions/runs/50079927212/job/902",
                  steps: [{ name: "Verify schema", conclusion: "failure" }],
                },
              ],
            },
          }),
          downloadJobLogsForWorkflowRun: async () => {
            throw new Error("410 Gone");
          },
        },
      },
    },
    repo: { owner: "acme", repo: "demo" },
    core: { info: () => {} },
    headSha: SHA_A,
    failedHeadSha: "",
    failedRunId: "50079927212",
  });
  assert.equal(checksWithAnnotations.length, 1);
  assert.equal(checksWithAnnotations[0].excerpt, "Failed steps: Verify schema");
  assert.equal(checksWithAnnotations[0].annotations.length, 1);
});
