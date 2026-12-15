"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const loadEsm = (file) =>
  import(pathToFileURL(path.join(__dirname, file)).href);

const LANES = {
  __typename: "Bot",
  login: "melodic-automation-lanes",
  databaseId: 337595936,
};
const OUTSIDER = { __typename: "User", login: "someone" };
const MEMBER = { __typename: "User", login: "member" };
const WORK_STATUS = { name: "Work status" };
const at = (hour) => `2026-12-10T0${hour}:00:00Z`;
const marked = (hour, __typename) => ({
  __typename: "IssueFieldChangedEvent",
  createdAt: at(hour),
  actor: { __typename },
  newValue: "agent-ready",
  issueField: WORK_STATUS,
});
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const record = (title, body, overrides = {}) => ({
  author: LANES,
  lastEditedAt: null,
  createdAt: at(2),
  body: `<!-- issue-admission-record -->\n${JSON.stringify({
    v: 1,
    actor_id: 1,
    title_sha256: sha256(title),
    body_sha256: sha256(body),
  })}`,
  ...overrides,
});
const chatter = (count, author = OUTSIDER) =>
  Array.from({ length: count }, () => ({ author, body: "x" }));

/** A ready issue as GitHub holds it, with every comment. */
const readyIssue = (overrides = {}) => ({
  number: 7,
  title: "Title",
  body: "Body",
  bodyText: "Body",
  author: OUTSIDER,
  authorAssociation: "NONE",
  lastEditedAt: null,
  events: [marked(3, "User")],
  comments: [],
  labels: [],
  fieldValues: [{ name: "agent-ready", field: WORK_STATUS }],
  ...overrides,
});

const argumentOf = (query, field) =>
  Number(new RegExp(`${field}\\(last: (\\d+)`, "u").exec(query)?.[1] ?? 0);

function githubWith(issue, { pulls = [], unreadable = false } = {}) {
  const node = (query) => ({
    ...issue,
    labels: { nodes: issue.labels },
    issueFieldValues: { nodes: issue.fieldValues },
    timelineItems: {
      pageInfo: { hasPreviousPage: false },
      nodes: issue.events,
    },
    comments: {
      totalCount: issue.comments.length,
      nodes: issue.comments.slice(-argumentOf(query, "comments")),
      pageInfo: { hasPreviousPage: false },
    },
  });
  return {
    graphql: async (query, { cursor } = {}) => {
      if (query.includes("issues(states: OPEN")) {
        return {
          repository: {
            issues: { pageInfo: { hasNextPage: false }, nodes: [node(query)] },
          },
        };
      }
      if (!query.includes("before: $cursor")) {
        return { repository: { issue: node(query) } };
      }
      if (unreadable) throw new Error("Something went wrong");
      const end = cursor === null ? issue.comments.length : Number(cursor);
      const start = Math.max(0, end - 100);
      return {
        repository: {
          issue: {
            comments: {
              nodes: issue.comments.slice(start, end),
              pageInfo: {
                hasPreviousPage: start > 0,
                startCursor: String(start),
              },
            },
          },
        },
      };
    },
    rest: {
      issues: {
        get: async () => ({
          data: {
            number: 7,
            state: "open",
            title: issue.title,
            body: issue.body,
            body_text: issue.bodyText,
            labels: [],
            user: { type: issue.author.__typename, login: issue.author.login },
            author_association: issue.authorAssociation,
          },
        }),
      },
      pulls: { list: async () => ({ data: pulls }) },
      actions: {
        getWorkflowRun: async () => ({ data: {} }),
        listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
      },
    },
  };
}

async function runStep(file, name, issue, options, env = {}) {
  const ops = await loadEsm(file);
  const dir = makeTemporaryDirectory("work-intake-");
  const payload = path.join(dir, "payload.json");
  const messages = [];
  await ops[name]({
    github: githubWith(issue, options),
    context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
    core: {
      info: (message) => messages.push(message),
      warning: (message) => messages.push(message),
      setOutput() {},
    },
    env: {
      PAYLOAD_FILE: payload,
      CONTEXT_DIR: dir,
      SELECTED_ISSUE: "7",
      RUN_ATTEMPT: "1",
      ...env,
    },
    now: () => Date.parse(at(5)),
  });
  const file_ =
    name === "stageWorkContext" ? path.join(dir, "context.json") : payload;
  return { ...JSON.parse(fs.readFileSync(file_, "utf8")), messages };
}

const PICKERS = [
  ["the work queue", "automation-work-queue.mjs", "fetchCandidateQueue"],
  ["admission", "automation-admission-ops.mjs", "fetchAdmissionState"],
];
const ROUTES = [{}, { EXPLICIT_ISSUE: "7" }];

const BOT_MARKS = [
  ["with a record of its text", true, {}],
  ["without a record", false, { comments: [] }],
  [
    "with a record of another body",
    false,
    { comments: [record("Title", "Earlier body")] },
  ],
  [
    "with a record of another title",
    false,
    { comments: [record("Earlier title", "Body")] },
  ],
  [
    "with a record that someone else wrote",
    false,
    { comments: [record("Title", "Body", { author: OUTSIDER })] },
  ],
  [
    "with a record by another account of the same name",
    false,
    {
      comments: [
        record("Title", "Body", { author: { ...LANES, databaseId: 1 } }),
      ],
    },
  ],
  [
    "with an edited record",
    false,
    { comments: [record("Title", "Body", { lastEditedAt: at(3) })] },
  ],
  [
    "with a broken record",
    false,
    {
      comments: [
        record("Title", "Body", {
          body: "<!-- issue-admission-record -->\n{",
        }),
      ],
    },
  ],
  [
    "that a person also marked",
    true,
    { comments: [], events: [marked(3, "Bot"), marked(4, "User")] },
  ],
  [
    "by a member",
    true,
    { comments: [], author: MEMBER, authorAssociation: "MEMBER" },
  ],
];
const markedByBot = (overrides) =>
  readyIssue({
    events: [marked(3, "Bot")],
    comments: [record("Title", "Body")],
    ...overrides,
  });

for (const [name, takes, overrides] of BOT_MARKS) {
  test(`the work context ${takes ? "takes" : "refuses"} an issue that a bot marked ready, ${name}`, async () => {
    const result = await runStep(
      "automation-work-ops.mjs",
      "stageWorkContext",
      markedByBot(overrides),
    ).then(
      ({ issue_number }) => `issue ${issue_number}`,
      ({ message }) => /held for a person/u.exec(message)?.[0] ?? message,
    );
    assert.equal(result, takes ? "issue 7" : "held for a person");
  });
}

test("admission holds an outsider's issue that has the ready mark only as a label", async () => {
  const issue = {
    fieldValues: [],
    events: [],
    labels: [{ name: "agent-ready" }],
  };
  const admit = async (overrides) =>
    (
      await runStep(
        "automation-admission-ops.mjs",
        "fetchAdmissionState",
        readyIssue({ ...issue, ...overrides }),
      )
    ).candidates.length;
  assert.equal(await admit({}), 0);
  assert.equal(await admit({ author: MEMBER, authorAssociation: "MEMBER" }), 1);
});

test("admission reads further comments only for an issue that is marked ready", async () => {
  const { candidates } = await runStep(
    "automation-admission-ops.mjs",
    "fetchAdmissionState",
    readyIssue({ fieldValues: [], comments: chatter(31) }),
    { unreadable: true },
  );
  assert.equal(candidates.length, 1);
});

test("the queries ask for the fields that the checks depend on", async () => {
  const { ISSUE_CHANGES_QUERY } = await loadEsm("automation-issue-hold.mjs");
  assert.match(
    ISSUE_CHANGES_QUERY,
    /comments\(last: 100\) \{ nodes \{ author \{ __typename \.\.\. on Bot \{ databaseId \} \} lastEditedAt body \} \}/u,
  );
  const { WORK_READY_ISSUES_QUERY, WORK_EXPLICIT_ISSUE_QUERY } = await loadEsm(
    "automation-work-queue.mjs",
  );
  for (const query of [WORK_READY_ISSUES_QUERY, WORK_EXPLICIT_ISSUE_QUERY]) {
    assert.match(query, /comments\(last: 30\) \{[^}]*\btotalCount\b/u);
  }
});

for (const [picker, file, step] of PICKERS) {
  for (const [name, takes, overrides] of BOT_MARKS) {
    test(`${picker} ${takes ? "takes" : "holds"} an issue that a bot marked ready, ${name}`, async () => {
      const issue = markedByBot(overrides);
      for (const env of ROUTES) {
        const { candidates } = await runStep(file, step, issue, {}, env);
        assert.equal(candidates.length, takes ? 1 : 0);
      }
    });
  }

  for (const [name, marker] of [
    ["the attempt limit", "class=agent attempt=2"],
    ["a cooldown", `class=agent attempt=1 next-after=${at(9)}`],
  ]) {
    test(`${picker} keeps ${name} after many later comments`, async () => {
      const failure = {
        author: LANES,
        body: `<!-- automation-work-failure ${marker} -->`,
      };
      for (const later of [0, 30, 250]) {
        const issue = readyIssue({ comments: [failure, ...chatter(later)] });
        for (const env of ROUTES) {
          const { candidates } = await runStep(file, step, issue, {}, env);
          const free = candidates.filter((one) => !one.cooldownUntilIso);
          assert.deepEqual(free, [], `${later} later comments`);
        }
      }
    });
  }

  test(`${picker} takes an issue with many comments and no failure`, async () => {
    for (const env of ROUTES) {
      const issue = readyIssue({ comments: chatter(250) });
      const { candidates } = await runStep(file, step, issue, {}, env);
      assert.equal(candidates.length, 1);
    }
  });

  test(`${picker} skips an issue when not all of its comments can be read`, async () => {
    for (const [comments, options] of [
      [chatter(1_001), {}],
      [chatter(31), { unreadable: true }],
    ]) {
      for (const env of ROUTES) {
        const run = await runStep(
          file,
          step,
          readyIssue({ comments }),
          options,
          env,
        );
        assert.deepEqual(run.candidates, []);
        assert.ok(
          run.messages.some((message) =>
            message.includes("not all of its comments could be read"),
          ),
        );
      }
    }
  });

  test(`${picker} counts an outsider's pull request only from this repository`, async () => {
    const pull = (number, repo, user, association) => ({
      number,
      body: "Fixes #7",
      head: { ref: "automation/slot-1/issue-7", repo },
      user: { login: user.login, type: user.__typename },
      author_association: association,
    });
    const here = { full_name: "acme/demo" };
    const fork = { full_name: "someone/demo" };
    const { openPullRequests } = await runStep(file, step, readyIssue(), {
      pulls: [
        pull(1, here, LANES, "CONTRIBUTOR"),
        pull(2, here, MEMBER, "MEMBER"),
        pull(3, fork, OUTSIDER, "CONTRIBUTOR"),
        pull(4, null, OUTSIDER, "NONE"),
        pull(5, fork, MEMBER, "MEMBER"),
        pull(6, { full_name: "Acme/Demo" }, OUTSIDER, "COLLABORATOR"),
        { ...pull(7, fork, OUTSIDER, ""), user: null },
      ],
    });
    assert.deepEqual(
      openPullRequests.map(({ number }) => number),
      [1, 2, 5, 6],
    );
  });
}

for (const [name, author, association, body, shown, expected, left = 0] of [
  [
    "our bots without their own markers",
    LANES,
    "CONTRIBUTOR",
    "Start <!-- marker key=1 -->\n`<!-- x -->` end",
    "Start\n<!-- x --> end",
    "Start \n`<!-- x -->` end",
    1,
  ],
  [
    "our bots without a note for a marker",
    LANES,
    "CONTRIBUTOR",
    "**Start** <!-- marker key=1 -->\nend",
    "Start\nend",
    "**Start** \nend",
    1,
  ],
  [
    "our bots with a note for other hidden text",
    LANES,
    "CONTRIBUTOR",
    "Start <b title='one two'>middle</b> end",
    "Start middle end",
    "Start [hidden text removed]middle</b> end",
  ],
  [
    "our bots that shows the note itself",
    LANES,
    "CONTRIBUTOR",
    "Say `[HTML comment removed]` <!-- x -->\nend",
    "Say [HTML comment removed]\nend",
    "[formatting and any hidden text removed]\nSay [HTML comment removed]\nend",
  ],
  [
    "a member as written",
    MEMBER,
    "MEMBER",
    "Start <!-- note --> end",
    "Start  end",
    "Start <!-- note --> end",
  ],
]) {
  test(`the work context gives an issue by ${name}`, async () => {
    const issue = readyIssue({
      author,
      authorAssociation: association,
      body,
      bodyText: shown,
    });
    const context = await runStep(
      "automation-work-ops.mjs",
      "stageWorkContext",
      issue,
    );
    assert.equal(context.body, expected);
    assert.deepEqual(
      context.messages.filter((message) => message.includes("HTML comment")),
      left > 0
        ? [`Left ${left} HTML comment(s) out of our bot's issue text.`]
        : [],
    );
  });
}
