"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  PR_UNBLOCK_CONTEXT_QUERY,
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
const { SHA_A, pullRequestNode, runCollect } = require("./collect-unblock-context-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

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

test("collectUnblockContext leaves a pull request into another branch alone, because its review waits for a retarget", async () => {
  const dir = makeTemporaryDirectory("collect-unblock-base-");
  const evaluate = async (baseRefName) => {
    const payloadFile = path.join(dir, "payload.json");
    const notes = [];
    const check = { id: 1, name: "CI Status", conclusion: "failure" };
    await collectUnblockContext({
      github: {
        graphql: async (query) => {
          assert.match(query, /defaultBranchRef \{ name \}/u);
          return {
            repository: {
              defaultBranchRef: { name: "main" },
              pullRequest: { headRefOid: SHA_A, baseRefName, state: "OPEN" },
            },
          };
        },
        paginate: async () => [],
        rest: {
          issues: {},
          pulls: {},
          checks: {
            listForRef: async () => ({ data: { check_runs: [check] } }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {}, info: (note) => notes.push(note) },
      env: {
        PR_NUMBER: "42",
        UNBLOCK_ENABLED: "true",
        EVAL_PAYLOAD_FILE: payloadFile,
        STANDARDS_DIR,
      },
    });
    return { notes, ...JSON.parse(fs.readFileSync(payloadFile, "utf8")) };
  };
  const stacked = await evaluate("feat/parent");
  assert.equal(stacked.unblockEnabled, false);
  assert.match(stacked.notes.join(), /targets feat\/parent and not main/u);
  assert.equal((await evaluate("main")).unblockEnabled, true);
});

test("parseConfiguredBots, isTrustedMarker, and isTrustedFeedback enforce strict bot and association boundaries", () => {
  assert.equal(baseBotLogin("Cursor-Bugbot[bot]"), "cursor-bugbot");
  assert.deepEqual(
    [...parseConfiguredBots('["Cursor-Bugbot[bot]", "", "claude"]')],
    ["cursor-bugbot", "claude"],
  );
  assert.deepEqual([...parseConfiguredBots("{malformed")], []);
  assert.deepEqual([...parseConfiguredBots('"not-an-array"')], []);

  assert.equal(isTrustedMarker({ user: { type: "Bot", login: "github-actions[bot]" } }), true);
  assert.equal(
    isTrustedMarker({
      user: { type: "Bot", login: "melodic-automation-lanes[bot]" },
    }),
    true,
  );
  assert.equal(isTrustedMarker({ user: { type: "User", login: "github-actions[bot]" } }), false);
  assert.equal(isTrustedMarker({ user: { type: "Bot", login: "untrusted-bot[bot]" } }), false);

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

const thread = (id, typename, login, association = "NONE") => ({
  id,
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
    const feedbackBots = new Set(["github-actions", "melodic-automation-lanes", "claude"]);
    const threads = filterUnresolvedThreads([thread("T_1", typename, login, association)], {
      configuredBots: new Set(["claude"]),
      feedbackBots,
    });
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
        ...thread("T_resolved", "Bot", "cursor-bugbot[bot]"),
        isResolved: true,
      },
      thread("T_configured_bot", "Bot", "cursor-bugbot[bot]"),
      thread("T_marker_only_bot", "Bot", "github-actions[bot]"),
      thread("T_owner", "User", "owner-user", "OWNER"),
      thread("T_external", "User", "driveby"),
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
  const [found] = filterUnresolvedThreads(
    [{ id: "T_1", isResolved: false, comments: { nodes: [comment] } }],
    { configuredBots, feedbackBots: configuredBots },
  );
  assert.equal(found.autoResolvable, false);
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
        pullRequest: pullRequestNode({
          headRefName: "feat/unblock",
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "bug" }],
          },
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
        }),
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
                details_url: "https://github.com/acme/demo/actions/runs/1/job/501",
                output: { title: "", summary: "" },
              },
              {
                id: 102,
                name: "Rich Annotation Check",
                conclusion: "timed_out",
                app: { slug: "github-actions" },
                details_url: "https://github.com/acme/demo/actions/runs/1/job/502",
                output: { title: "", summary: "" },
              },
              {
                id: 103,
                name: "Erroring API Check",
                conclusion: "action_required",
                app: { slug: "github-actions" },
                details_url: "https://github.com/acme/demo/actions/runs/1/job/503",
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
  const wfPath = path.join(REPO_ROOT, ".github", "workflows", "unblock-pull-request.yml");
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
  const fetchStep = wfDoc.jobs["resolve-unblock"].steps.find((s) => s.id === "collect");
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
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/unblock-pull-request.yml"), "utf8"),
  ).jobs["push-unblock"].steps.find(({ id }) => id === "push");
  const headlineFor = (number) =>
    pushStep.with["commit-headline"].replace(
      `\${{ needs.resolve-unblock.outputs.pr-number }}`,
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
                details_url: "https://github.com/acme/demo/actions/runs/1/job/501",
                output: {},
              },
            ],
          },
        }),
        listAnnotations: async () => ({
          data: [{ annotation_level: "notice", message: "B".repeat(250) }, warning, failure],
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
  const payload = await runCollect({
    env: {
      PR_NUMBER: "42",
      OPTIONS_JSON: JSON.stringify({
        "unblock-enabled": "true",
        "max-rounds": "5",
        "pipeline-outcome": "changes-requested",
        "trigger-event": "workflow_dispatch",
        "reviewers-trusted-bots": '["coderabbitai"]',
      }),
    },
  });
  assert.equal(payload.unblockEnabled, true);
  assert.equal(payload.maxRounds, 5);
  assert.equal(payload.pipelineOutcome, "changes-requested");
  assert.equal(payload.triggerEvent, "workflow_dispatch");
  assert.deepEqual(payload.configuredReviewerBots, ["coderabbitai"]);
});

test("collectUnblockContext queries PR author and normalizes GraphQL bot logins for Dependabot", async () => {
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /author\s*\{\s*__typename\s+login\s*\}/u);

  const payload = await runCollect({
    pullRequest: {
      headRefName: "dependabot/npm/biome",
      author: { __typename: "Bot", login: "dependabot" },
    },
    env: { PR_NUMBER: "43", UNBLOCK_ENABLED: "true" },
  });
  assert.equal(payload.authorLogin, "dependabot[bot]");
  assert.equal(payload.authorIsBot, true);
});

test("collectUnblockContext queries id, isInMergeQueue, and autoMergeRequest.mergeMethod and records them in eval payload", async () => {
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bisInMergeQueue\b/u);
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /autoMergeRequest\s*\{\s*mergeMethod\s*\}/u);

  const runWithPr = (overrides) =>
    runCollect({
      pullRequest: {
        id: "PR_kwDO900",
        headRefName: "feat/automerge",
        mergeable: "MERGEABLE",
        mergeStateStatus: "UNSTABLE",
        ...overrides,
      },
      env: { PR_NUMBER: "90", UNBLOCK_ENABLED: "true" },
    });

  const enabledPayload = await runWithPr({
    isInMergeQueue: true,
    autoMergeRequest: { mergeMethod: "SQUASH" },
  });
  assert.equal(enabledPayload.prNodeId, "PR_kwDO900");
  assert.equal(enabledPayload.isInMergeQueue, true);
  assert.deepEqual(enabledPayload.autoMergeRequest, {
    enabled: true,
    mergeMethod: "SQUASH",
  });

  const disabledPayload = await runWithPr({
    isInMergeQueue: false,
    autoMergeRequest: null,
  });
  assert.equal(disabledPayload.prNodeId, "PR_kwDO900");
  assert.equal(disabledPayload.isInMergeQueue, false);
  assert.equal(disabledPayload.autoMergeRequest, null);
});

test("collectUnblockContext extracts head commit timestamp/author and forwards active-author-cooldown-minutes", async () => {
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bcommittedDate\b/u);
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bauthoredDate\b/u);

  const payload = await runCollect({
    pullRequest: {
      headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      commits: {
        nodes: [
          {
            commit: {
              oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              committedDate: "2026-12-25T18:20:00Z",
              authoredDate: "2026-12-25T18:19:00Z",
              messageHeadline: "feat: wip local commit",
              author: { name: "Developer", user: { login: "octocat" } },
            },
          },
        ],
      },
    },
    env: {
      PR_NUMBER: "91",
      OPTIONS_JSON: JSON.stringify({
        "unblock-enabled": "true",
        "active-author-cooldown-minutes": "15",
      }),
    },
  });
  assert.equal(payload.headCommitTimestamp, "2026-12-25T18:20:00Z");
  assert.equal(payload.headCommitAuthorLogin, "octocat");
  assert.equal(payload.headCommitAuthorIsBot, false);
  assert.equal(payload.activeAuthorCooldownMinutes, 15);

  const botPayload = await runCollect({
    pullRequest: {
      headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      commits: {
        nodes: [
          {
            commit: {
              oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              committedDate: "2026-12-25T18:29:00Z",
              authoredDate: "2026-12-25T18:29:00Z",
              messageHeadline: "fix(unblock): remediate PR #92 failures",
              author: {
                name: "melodic-automation-lanes[bot]",
                user: { login: "melodic-automation-lanes[bot]" },
              },
            },
          },
        ],
      },
    },
    env: {
      PR_NUMBER: "92",
      OPTIONS_JSON: JSON.stringify({
        "unblock-enabled": "true",
        "active-author-cooldown-minutes": "0",
      }),
    },
  });
  assert.equal(botPayload.headCommitAuthorIsBot, true);
  assert.equal(botPayload.activeAuthorCooldownMinutes, 0);
});

test("collectUnblockContext skips GitHub API calls when unblock-enabled is false", async () => {
  const os = require("node:os");
  const { collectUnblockContext } = require("../actions/collect-unblock-context/collect.cjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collect-unblock-disabled-"));
  const payloadFile = path.join(tmpDir, "eval.json");
  const outputs = {};
  let graphqlCalls = 0;
  try {
    await collectUnblockContext({
      github: {
        graphql: async () => {
          graphqlCalls += 1;
          throw new Error("should not call graphql when disabled");
        },
      },
      context: { repo: { owner: "o", repo: "r" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
      },
      env: {
        PR_NUMBER: "42",
        EVAL_PAYLOAD_FILE: payloadFile,
        OPTIONS_JSON: JSON.stringify({ "unblock-enabled": "false" }),
      },
    });
    assert.equal(graphqlCalls, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(payloadFile, "utf8")), {
      unblockEnabled: false,
      failingChecks: [],
      comments: [],
      reviewFindings: [],
      unresolvedThreads: [],
    });
    assert.equal(outputs["head-sha"], "");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
