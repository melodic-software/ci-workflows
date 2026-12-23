"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  baseBotLogin,
  collectFailingChecks,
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
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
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
        STANDARDS_DIR,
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

for (const [name, login, typename, association, read] of [
  ["an organization member", "member", "User", "MEMBER", true],
  ["our lanes app", "melodic-automation-lanes", "Bot", "NONE", true],
  ["our workflow bot", "github-actions", "Bot", "CONTRIBUTOR", true],
  ["an outside collaborator", "guest", "User", "COLLABORATOR", false],
  ["a past contributor", "helper", "User", "CONTRIBUTOR", false],
  ["a stranger", "stranger", "User", "NONE", false],
]) {
  test(`unblock ${read ? "reads" : "leaves out"} the thread and the review of ${name}`, () => {
    const feedbackBots = new Set([
      "github-actions",
      "melodic-automation-lanes",
      "claude",
    ]);
    const threads = filterUnresolvedThreads(
      [
        {
          id: "T_1",
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { __typename: typename, login },
                authorAssociation: association,
                body: "Check the null case",
              },
            ],
          },
        },
      ],
      { configuredBots: new Set(["claude"]), feedbackBots },
    );
    const reviews = selectLatestChangesRequestedReviews(
      [
        {
          user: { id: 1, type: typename, login },
          author_association: association,
          state: "CHANGES_REQUESTED",
          body: "Check the null case",
        },
      ],
      feedbackBots,
    );
    assert.deepEqual([threads.length, reviews.length], read ? [1, 1] : [0, 0]);
  });
}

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
      STANDARDS_DIR,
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
        STANDARDS_DIR,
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

test("collectUnblockContext queries PR author and normalizes GraphQL bot logins for Dependabot", async () => {
  const {
    PR_UNBLOCK_CONTEXT_QUERY,
  } = require("../actions/collect-unblock-context/collect.cjs");
  assert.match(
    PR_UNBLOCK_CONTEXT_QUERY,
    /author\s*\{\s*__typename\s+login\s*\}/u,
  );

  const dir = makeTemporaryDirectory("unblock-author-");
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
            headRefName: "dependabot/npm/biome",
            baseRefName: "main",
            author: { __typename: "Bot", login: "dependabot" },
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
        PR_NUMBER: "43",
        UNBLOCK_ENABLED: "true",
        STANDARDS_DIR,
        EVAL_PAYLOAD_FILE: payloadFile,
      },
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.authorLogin, "dependabot[bot]");
    assert.equal(payload.authorIsBot, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("collectUnblockContext queries id, isInMergeQueue, and autoMergeRequest.mergeMethod and records them in eval payload", async () => {
  const {
    PR_UNBLOCK_CONTEXT_QUERY,
  } = require("../actions/collect-unblock-context/collect.cjs");
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bisInMergeQueue\b/u);
  assert.match(
    PR_UNBLOCK_CONTEXT_QUERY,
    /autoMergeRequest\s*\{\s*mergeMethod\s*\}/u,
  );

  const dir = makeTemporaryDirectory("unblock-automerge-ctx-");
  try {
    const runWithPr = async (prOverrides, filename) => {
      const payloadFile = path.join(dir, filename);
      await collectUnblockContext({
        github: {
          graphql: async () => ({
            repository: {
              pullRequest: {
                id: "PR_kwDO900",
                state: "OPEN",
                isDraft: false,
                isCrossRepository: false,
                headRefOid: SHA_A,
                headRefName: "feat/automerge",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                mergeStateStatus: "UNSTABLE",
                isInMergeQueue: false,
                autoMergeRequest: null,
                headRepository: { nameWithOwner: "acme/demo" },
                baseRepository: { nameWithOwner: "acme/demo" },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                commits: { nodes: [] },
                reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
                ...prOverrides,
              },
            },
          }),
          paginate: async () => [],
          rest: {
            issues: { listComments: async () => ({ data: [] }) },
            checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
            pulls: { listReviews: async () => ({ data: [] }) },
          },
        },
        context: { repo: { owner: "acme", repo: "demo" } },
        core: { info: () => {}, setOutput: () => {} },
        env: {
          PR_NUMBER: "90",
          UNBLOCK_ENABLED: "true",
          STANDARDS_DIR,
          EVAL_PAYLOAD_FILE: payloadFile,
        },
      });
      return JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    };

    const enabledPayload = await runWithPr(
      {
        isInMergeQueue: true,
        autoMergeRequest: { mergeMethod: "SQUASH" },
      },
      "enabled.json",
    );
    assert.equal(enabledPayload.prNodeId, "PR_kwDO900");
    assert.equal(enabledPayload.isInMergeQueue, true);
    assert.deepEqual(enabledPayload.autoMergeRequest, {
      enabled: true,
      mergeMethod: "SQUASH",
    });

    const disabledPayload = await runWithPr(
      {
        isInMergeQueue: false,
        autoMergeRequest: null,
      },
      "disabled.json",
    );
    assert.equal(disabledPayload.prNodeId, "PR_kwDO900");
    assert.equal(disabledPayload.isInMergeQueue, false);
    assert.equal(disabledPayload.autoMergeRequest, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
