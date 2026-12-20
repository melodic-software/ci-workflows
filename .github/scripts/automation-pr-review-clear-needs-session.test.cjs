const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const SHA1 = "1111111111111111111111111111111111111111";
const SHA2 = "2222222222222222222222222222222222222222";
const SHA3 = "3333333333333333333333333333333333333333";
const COMMENT_AT = "2026-12-20T10:00:00Z";
const LABELED_AT = "2026-12-20T10:00:03Z";
const MUCH_LATER_AT = "2026-12-20T10:10:00Z";

async function loadPrOps() {
  return import(
    pathToFileURL(path.join(__dirname, "automation-pr-review-ops.mjs")).href
  );
}

function trustedBotUser(login = "github-actions[bot]") {
  return { login, type: "Bot" };
}

function labeledEvent({
  actor = trustedBotUser(),
  labelName = "needs-session",
  createdAt = LABELED_AT,
} = {}) {
  return {
    event: "labeled",
    actor,
    label: { name: labelName },
    created_at: createdAt,
  };
}

function unblockComment(
  sha,
  {
    user = trustedBotUser(),
    roundSha = sha,
    status = "needs-session",
    createdAt = COMMENT_AT,
    updatedAt = COMMENT_AT,
  } = {},
) {
  const shortSha = sha.slice(0, 12);
  return {
    id: 101,
    user,
    created_at: createdAt,
    updated_at: updatedAt,
    body: [
      "<!-- automation-unblock-pull-request -->",
      `<!-- automation-unblock-pull-request:v1 status=${status} round=1 sha=${shortSha} -->`,
      `### PR Unblock: ${status} (round 1/3) (\`${sha.slice(0, 7)}\`)`,
      "",
      "<!-- automation-unblock-pull-request -->",
      `<!-- automation-unblock-pull-request:v1 sha=${roundSha} attempt=1 -->`,
    ].join("\n"),
  };
}

function mergeQueueEscalationComment(
  fingerprint,
  {
    user = trustedBotUser("melodic-automation-lanes[bot]"),
    dedupeKey = "merge-queue-unblock-escalation",
    createdAt = COMMENT_AT,
    updatedAt = COMMENT_AT,
  } = {},
) {
  return {
    id: 202,
    user,
    created_at: createdAt,
    updated_at: updatedAt,
    body: [
      `<!-- merge-queue-escalation key=${dedupeKey} -->`,
      ...(fingerprint
        ? [`<!-- merge-queue-escalation-fingerprint ${fingerprint} -->`]
        : []),
      "",
      "Merge queue escalation details.",
    ].join("\n"),
  };
}

async function runPublishVerdict({
  pr = {
    state: "open",
    merged: false,
    base: { ref: "main" },
    head: { sha: SHA2 },
    labels: [{ name: "needs-session" }],
  },
  comments = [],
  events = [labeledEvent()],
  includeListEvents = true,
  includePaginate = true,
  listEventsImpl,
  reduced = {
    pipelineOutcome: "pass",
    codeVerdict: "pass",
    securityVerdict: "pass",
    specStatus: "skip",
    verifyHold: false,
  },
  payload = { pull_request: { base: { ref: "main" } } },
  env = {},
  removeLabelImpl,
} = {}) {
  const prOps = await loadPrOps();
  const removedLabels = [];
  const warnings = [];
  const infos = [];
  const failed = [];
  let pullsGetCalls = 0;
  let listCommentsCalls = 0;
  let listEventsCalls = 0;

  const listComments = async () => {
    listCommentsCalls += 1;
    return { data: comments };
  };
  const listEvents = async (params) => {
    listEventsCalls += 1;
    if (listEventsImpl) {
      return listEventsImpl(params);
    }
    return { data: events };
  };

  const issues = {
    listComments,
    ...(includeListEvents ? { listEvents } : {}),
    createComment: async () => ({ data: { id: 999 } }),
    updateComment: async () => ({}),
    removeLabel: async (params) => {
      if (removeLabelImpl) {
        await removeLabelImpl(params);
      }
      removedLabels.push(params);
    },
  };

  const github = {
    ...(includePaginate
      ? {
          paginate: async (endpoint, params) => {
            if (endpoint === listEvents) {
              const res = await listEvents(params);
              return res.data;
            }
            const res = await listComments(params);
            return res.data;
          },
        }
      : {}),
    rest: {
      pulls: {
        get: async () => {
          pullsGetCalls += 1;
          return { data: pr };
        },
      },
      issues,
    },
  };

  await prOps.publishPrVerdict({
    github,
    context: {
      repo: { owner: "acme", repo: "demo" },
      payload,
    },
    core: {
      setOutput: () => {},
      exportVariable: () => {},
      setFailed: (msg) => failed.push(msg),
      info: (msg) => infos.push(msg),
      warning: (msg) => warnings.push(msg),
    },
    env: {
      PR_NUMBER: "42",
      HEAD_SHA: SHA2,
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify(reduced),
      ...env,
    },
  });

  return {
    removedLabels,
    warnings,
    infos,
    failed,
    pullsGetCalls,
    listCommentsCalls,
    listEventsCalls,
  };
}

test("passing verdict on SHA2 removes stale needs-session from trusted escalating unblock comment on SHA1 and leaves other labels untouched", async () => {
  for (const status of ["needs-session", "escalate-max-rounds"]) {
    const result = await runPublishVerdict({
      pr: {
        state: "open",
        merged: false,
        base: { ref: "main" },
        head: { sha: SHA2 },
        labels: [
          { name: "Needs-Session" },
          { name: "needs-human" },
          { name: "do-not-merge" },
          { name: "security: outside-actor" },
          { name: "attended" },
        ],
      },
      comments: [unblockComment(SHA1, { status })],
      events: [labeledEvent({ labelName: "Needs-Session" })],
    });

    assert.deepEqual(
      result.removedLabels,
      [
        {
          owner: "acme",
          repo: "demo",
          issue_number: 42,
          name: "Needs-Session",
        },
      ],
      status,
    );
    assert.deepEqual(result.failed, [], status);
    assert.deepEqual(result.warnings, [], status);
    assert.equal(result.pullsGetCalls, 1, status);
    assert.equal(result.listEventsCalls, 1, status);
    assert.equal(result.listCommentsCalls, 1, status);
    assert.equal(result.infos.length, 1, status);
    assert.match(result.infos[0], /Needs-Session/u, status);
  }
});

test("passing verdict on SHA2 removes stale needs-session from trusted merge-queue-escalation comment on SHA1 (including non-paginated listEvents)", async () => {
  const result = await runPublishVerdict({
    comments: [
      mergeQueueEscalationComment(`${SHA1}:protected-paths:checks_failed`),
    ],
    events: [
      labeledEvent({
        actor: trustedBotUser("melodic-automation-lanes[bot]"),
      }),
    ],
    includePaginate: false,
  });

  assert.deepEqual(result.removedLabels, [
    { owner: "acme", repo: "demo", issue_number: 42, name: "needs-session" },
  ]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.listEventsCalls, 1);
});

test("passing verdict on SHA2 reuses already-loaded comments and fetches pulls.get when not pre-fetched", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clear-needs-session-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const commentOut = path.join(tmpDir, "verdict.md");
  fs.writeFileSync(commentOut, "<!-- automation-review-pull-request -->\npass");

  const result = await runPublishVerdict({
    payload: {},
    comments: [unblockComment(SHA1)],
    reduced: {
      pipelineOutcome: "pass",
      advisoryReasons: ["advisory note"],
    },
    env: {
      COMMENT_OUT: commentOut,
    },
  });

  assert.equal(result.pullsGetCalls, 1);
  assert.equal(result.listEventsCalls, 1);
  assert.equal(result.listCommentsCalls, 1);
  assert.equal(result.removedLabels.length, 1);
  assert.equal(result.removedLabels[0].name, "needs-session");
});

test("passing verdict makes zero extra API calls when needs-session is not on the PR", async () => {
  const result = await runPublishVerdict({
    pr: {
      state: "open",
      merged: false,
      base: { ref: "main" },
      head: { sha: SHA2 },
      labels: [{ name: "needs-human" }, { name: "do-not-merge" }],
    },
    comments: [unblockComment(SHA1)],
  });

  assert.equal(result.pullsGetCalls, 1);
  assert.equal(result.listEventsCalls, 0);
  assert.equal(result.listCommentsCalls, 0);
  assert.deepEqual(result.removedLabels, []);
});

test("passing verdict on SHA2 does not remove needs-session when maintainer applied it after an older bot comment", async () => {
  const result = await runPublishVerdict({
    comments: [unblockComment(SHA1, { status: "needs-session" })],
    events: [
      labeledEvent({ actor: trustedBotUser(), createdAt: LABELED_AT }),
      {
        event: "unlabeled",
        actor: { login: "kyle-sexton", type: "User" },
        label: { name: "needs-session" },
        created_at: "2026-12-20T10:05:00Z",
      },
      labeledEvent({
        actor: { login: "kyle-sexton", type: "User" },
        createdAt: "2026-12-20T10:06:00Z",
      }),
    ],
  });

  assert.deepEqual(result.removedLabels, []);
  assert.equal(result.listEventsCalls, 1);
  assert.equal(result.listCommentsCalls, 0);
});

test("passing verdict on SHA2 does not remove needs-session for non-escalating unblock statuses or missing status", async () => {
  const nonEscalatingCases = [
    ["status=unblocked", [unblockComment(SHA1, { status: "unblocked" })]],
    ["status=no-changes", [unblockComment(SHA1, { status: "no-changes" })]],
    ["status=skipped", [unblockComment(SHA1, { status: "skipped" })]],
    ["status=needs-human", [unblockComment(SHA1, { status: "needs-human" })]],
    ["status=push-failed", [unblockComment(SHA1, { status: "push-failed" })]],
    [
      "status=closing-failed",
      [unblockComment(SHA1, { status: "closing-failed" })],
    ],
    ["status=agent-failed", [unblockComment(SHA1, { status: "agent-failed" })]],
    [
      "round marker without explicit status",
      [
        {
          id: 55,
          user: trustedBotUser(),
          created_at: COMMENT_AT,
          updated_at: COMMENT_AT,
          body: `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${SHA1} attempt=1 -->`,
        },
      ],
    ],
  ];

  for (const [label, comments] of nonEscalatingCases) {
    const result = await runPublishVerdict({ comments });
    assert.deepEqual(result.removedLabels, [], label);
  }
});

test("passing verdict on SHA2 fails closed when listEvents is unavailable, empty, fails, or label event is newer than escalation comment", async () => {
  const missingApi = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    includeListEvents: false,
  });
  assert.deepEqual(missingApi.removedLabels, []);
  assert.deepEqual(missingApi.failed, []);

  const noEvents = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    events: [],
  });
  assert.deepEqual(noEvents.removedLabels, []);

  const spoofedActor = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    events: [
      labeledEvent({
        actor: { login: "github-actions[bot]", type: "User" },
      }),
    ],
  });
  assert.deepEqual(spoofedActor.removedLabels, []);

  const untrustedBotActor = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    events: [
      labeledEvent({
        actor: { login: "dependabot[bot]", type: "Bot" },
      }),
    ],
  });
  assert.deepEqual(untrustedBotActor.removedLabels, []);

  const newerLabelEvent = await runPublishVerdict({
    comments: [unblockComment(SHA1, { updatedAt: COMMENT_AT })],
    events: [labeledEvent({ createdAt: MUCH_LATER_AT })],
  });
  assert.deepEqual(newerLabelEvent.removedLabels, []);

  const listEventsError = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    listEventsImpl: async () => {
      throw new Error("HTTP 502 bad gateway");
    },
  });
  assert.deepEqual(listEventsError.removedLabels, []);
  assert.deepEqual(listEventsError.failed, []);
  assert.equal(listEventsError.warnings.length, 1);
  assert.match(listEventsError.warnings[0], /HTTP 502 bad gateway/u);
});

test("passing verdict on SHA2 does not remove needs-session when a trusted escalation comment matches SHA2", async () => {
  const sameShaCases = [
    ["unblock full 40-char SHA2", [unblockComment(SHA2)]],
    [
      "unblock 7-char prefix SHA2",
      [
        {
          id: 1,
          user: trustedBotUser(),
          created_at: COMMENT_AT,
          updated_at: COMMENT_AT,
          body: `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 status=needs-session sha=${SHA2.slice(0, 7).toUpperCase()} attempt=1 -->`,
        },
      ],
    ],
    [
      "unblock composite merge_group key for SHA2",
      [
        unblockComment(SHA1, {
          roundSha: `${SHA2}:merge_group:${SHA3}`,
        }),
      ],
    ],
    [
      "merge-queue-escalation full SHA2 fingerprint",
      [mergeQueueEscalationComment(`${SHA2}:checks_failed`)],
    ],
    [
      "merge-queue-escalation 7-char prefix fingerprint",
      [mergeQueueEscalationComment(`${SHA2.slice(0, 7)}:stranded`)],
    ],
    [
      "older SHA1 unblock plus current SHA2 merge-queue-escalation",
      [unblockComment(SHA1), mergeQueueEscalationComment(SHA2)],
    ],
  ];

  for (const [label, comments] of sameShaCases) {
    const result = await runPublishVerdict({ comments });
    assert.deepEqual(result.removedLabels, [], label);
  }
});

test("passing verdict on SHA2 does not remove needs-session for human-applied labels, spoofed markers, or unparsable markers", async () => {
  const untrustedCases = [
    ["no comments at all", []],
    [
      "only unrelated trusted bot comment",
      [
        {
          id: 10,
          user: trustedBotUser(),
          created_at: COMMENT_AT,
          updated_at: COMMENT_AT,
          body: "<!-- automation-review-pull-request -->\nLooks good",
        },
      ],
    ],
    [
      "human user spoofing unblock marker",
      [unblockComment(SHA1, { user: { login: "alice", type: "User" } })],
    ],
    [
      "human user spoofing merge-queue-escalation marker",
      [
        mergeQueueEscalationComment(SHA1, {
          user: { login: "mallory", type: "User" },
        }),
      ],
    ],
    [
      "non-Bot user with bot login spoofing marker",
      [
        unblockComment(SHA1, {
          user: { login: "github-actions[bot]", type: "User" },
        }),
      ],
    ],
    [
      "untrusted bot spoofing marker",
      [
        unblockComment(SHA1, {
          user: { login: "dependabot[bot]", type: "Bot" },
        }),
      ],
    ],
    [
      "trusted merge-queue-escalation without fingerprint",
      [mergeQueueEscalationComment("")],
    ],
    [
      "trusted merge-queue-escalation with non-hex fingerprint",
      [mergeQueueEscalationComment("none:checks_failed")],
    ],
    [
      "older SHA1 unblock plus trusted merge-queue-escalation without parseable SHA",
      [unblockComment(SHA1), mergeQueueEscalationComment("")],
    ],
  ];

  for (const [label, comments] of untrustedCases) {
    const result = await runPublishVerdict({ comments });
    assert.deepEqual(result.removedLabels, [], label);
  }
});

test("stale PR head, closed PR, non-pass outcome, or shouldSetFailed does not remove needs-session", async () => {
  const skippedCases = [
    [
      "PR head moved to SHA3",
      {
        pr: {
          state: "open",
          merged: false,
          base: { ref: "main" },
          head: { sha: SHA3 },
          labels: [{ name: "needs-session" }],
        },
      },
    ],
    [
      "PR is closed",
      {
        pr: {
          state: "closed",
          merged: false,
          base: { ref: "main" },
          head: { sha: SHA2 },
          labels: [{ name: "needs-session" }],
        },
      },
    ],
    [
      "HEAD_SHA is empty",
      {
        env: { HEAD_SHA: "" },
      },
    ],
    [
      "outcome is fail",
      {
        reduced: { pipelineOutcome: "fail", failureReasons: ["lint"] },
      },
    ],
    [
      "outcome is hold",
      {
        reduced: { pipelineOutcome: "hold", holdReasons: ["spec hold"] },
      },
    ],
    [
      "shouldSetFailed is true on pass",
      {
        reduced: { pipelineOutcome: "pass", shouldSetFailed: true },
      },
    ],
  ];

  for (const [label, overrides] of skippedCases) {
    const result = await runPublishVerdict({
      comments: [unblockComment(SHA1)],
      ...overrides,
    });
    assert.deepEqual(result.removedLabels, [], label);
  }
});

test("removeLabel HTTP 404 is ignored silently and non-404 errors warn without failing publishPrVerdict", async () => {
  const notFoundErr = Object.assign(new Error("Label does not exist"), {
    status: 404,
  });
  const res404 = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    removeLabelImpl: async () => {
      throw notFoundErr;
    },
  });
  assert.deepEqual(res404.failed, []);
  assert.deepEqual(res404.warnings, []);
  assert.deepEqual(res404.infos, []);

  const res500 = await runPublishVerdict({
    comments: [unblockComment(SHA1)],
    removeLabelImpl: async () => {
      throw Object.assign(new Error("HTTP 500 internal error"), {
        status: 500,
      });
    },
  });
  assert.deepEqual(res500.failed, []);
  assert.equal(res500.warnings.length, 1);
  assert.match(res500.warnings[0], /HTTP 500 internal error/u);
});
