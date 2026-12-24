"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluateTemplate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LANES_BOT, LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPORTER = { __typename: "User", login: "reporter" };
const OUTSIDER = { __typename: "User", login: "someone" };
const WORKFLOW_BOT = {
  __typename: "Bot",
  login: "github-actions",
  databaseId: 41898282,
};
const TRIAGE_MARKER = "<!-- automation-work-triage -->";

const comment = (author, body, overrides = {}) => ({
  databaseId: 1,
  author,
  authorAssociation: "NONE",
  editor: null,
  lastEditedAt: null,
  createdAt: "2026-12-10T01:00:00Z",
  body,
  bodyText: body,
  ...overrides,
});

const LANES = [
  ["triage", "automation-work-triage-ops.mjs", "stageWorkTriageContext", "0"],
  ["explore and research", "automation-investigation-ops.mjs", "stageInvestigationContext", "1"],
];

async function stage([, file, step], comments, user = REPORTER, issue = {}) {
  const { body_text: bodyText = "Body", ...fields } = issue;
  const ops = await import(pathToFileURL(path.join(__dirname, file)).href);
  const dir = makeTemporaryDirectory("issue-context-");
  const dedupFile = path.join(dir, "dedup.json");
  await ops[step]({
    github: {
      graphql: async (query) => ({
        repository: {
          issue: query.includes("comments(")
            ? {
                comments: {
                  pageInfo: { hasPreviousPage: false },
                  nodes: comments,
                },
              }
            : { issueFieldValues: { nodes: [] } },
        },
      }),
      paginate: async () => comments.map(({ author, body }, id) => ({ id, user: author, body })),
      rest: {
        issues: {
          listComments() {},
          get: async ({ mediaType }) => ({
            data: {
              title: "Title",
              body: "Body",
              ...(mediaType?.format === "full" && { body_text: bodyText }),
              labels: [],
              ...fields,
              user: user && {
                type: user.__typename,
                login: user.login,
                id: user.databaseId,
              },
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput() {} },
    env: {
      ISSUE_NUMBER: "7",
      CONTEXT_DIR: dir,
      STANDARDS_DIR,
      DEDUP_INPUT_FILE: dedupFile,
    },
  });
  const context = JSON.parse(fs.readFileSync(path.join(dir, "context.json"), "utf8"));
  return {
    shown: context.comments.map(({ body }) => body),
    notShown: context.comments_not_shown,
    comments: context.comments,
    title: context.title,
    body: context.body,
    dedupFile,
  };
}

for (const lane of LANES) {
  for (const [name, shown] of [
    [
      "an owner",
      comment({ __typename: "User", login: "owner" }, "x", {
        authorAssociation: "OWNER",
      }),
    ],
    [
      "a member",
      comment({ __typename: "User", login: "member" }, "x", {
        authorAssociation: "MEMBER",
      }),
    ],
    ["one of our lanes", comment(LANES_BOT, "x")],
    ["a listed person", comment(LISTED_PERSON, "x", { authorAssociation: "CONTRIBUTOR" })],
    ["the reporter", comment(REPORTER, "x")],
    [
      "the reporter, who edited it",
      comment(REPORTER, "x", {
        editor: REPORTER,
        lastEditedAt: "2026-12-10T02:00:00Z",
      }),
    ],
  ]) {
    test(`${lane[0]} shows a comment by ${name}`, async () => {
      const { shown: bodies, notShown } = await stage(lane, [shown]);
      assert.deepEqual(bodies, ["x"]);
      assert.equal(notShown, 0);
    });
  }

  for (const [name, hidden, user] of [
    ["another outsider", comment(OUTSIDER, "secret text")],
    [
      "a bot that is not one of our lanes",
      comment({ __typename: "Bot", login: "other-app" }, "secret text"),
    ],
    ["a bot with the reporter's login", comment({ ...REPORTER, __typename: "Bot" }, "secret text")],
    [
      "another app with one of our lanes' names",
      comment({ ...LANES_BOT, databaseId: 99 }, "secret text"),
    ],
    ["the workflow bot", comment(WORKFLOW_BOT, "secret text")],
    [
      "the workflow bot, with a marker later on",
      comment(WORKFLOW_BOT, `secret text ${TRIAGE_MARKER}`),
    ],
    [
      "an outside collaborator",
      comment(OUTSIDER, "secret text", { authorAssociation: "COLLABORATOR" }),
    ],
    ["a deleted account", comment(null, "secret text")],
    ["a deleted account on its own issue", comment(null, "secret text"), null],
    ["the reporter of an unknown issue author", comment(REPORTER, "secret text"), null],
    [
      "the reporter, edited by someone else",
      comment(REPORTER, "secret text", {
        editor: OUTSIDER,
        lastEditedAt: "2026-12-10T02:00:00Z",
      }),
    ],
  ]) {
    test(`${lane[0]} counts but does not show a comment by ${name}`, async () => {
      const result = await stage(lane, [hidden], user);
      assert.deepEqual(result.comments, []);
      assert.equal(result.notShown, 1);
    });
  }

  test(`${lane[0]} shows what the workflow bot posts for a lane`, async () => {
    const body = `${TRIAGE_MARKER}\nReady.`;
    const { shown } = await stage(lane, [comment(WORKFLOW_BOT, body)]);
    assert.deepEqual(shown, [body]);
  });

  test(`${lane[0]} counts the comments its limit leaves out`, async () => {
    const many = Array.from({ length: 31 }, (_, n) => comment(REPORTER, `${n}`));
    const { shown, notShown } = await stage(lane, [comment(OUTSIDER, "secret text"), ...many]);
    assert.equal(shown.length, 30);
    assert.equal(shown[0], lane[3]);
    assert.equal(notShown, 2);
  });
}

const NOTE = "[formatting and any hidden text removed]";
for (const lane of LANES) {
  test(`${lane[0]} sees an outsider's text as GitHub shows it`, async () => {
    const text = "One <!-- x -->\nTwo";
    const issue = { title: "A\u200Bb", body: text, body_text: "One" };
    const member = { __typename: "User", login: "member" };
    const comments = [
      comment(REPORTER, text, { bodyText: "One" }),
      comment(member, text, { bodyText: "One", authorAssociation: "MEMBER" }),
    ];
    const cleaned = `${NOTE}\nOne`;

    const outsiders = await stage(lane, comments, REPORTER, issue);
    assert.equal(outsiders.title, "Ab");
    assert.equal(outsiders.body, cleaned);
    assert.deepEqual(outsiders.shown, [cleaned, text]);

    const members = await stage(lane, comments, member, {
      ...issue,
      author_association: "MEMBER",
    });
    assert.equal(members.title, issue.title);
    assert.equal(members.body, text);
  });
}

test("triage still compares the issue as written with its earlier runs", async () => {
  const issue = { body: "One\nTwo", body_text: "One" };
  const { dedupFile } = await stage(LANES[0], [], REPORTER, issue);
  assert.equal(JSON.parse(fs.readFileSync(dedupFile, "utf8")).body, "One\nTwo");
});

test("the comment query asks for the text that GitHub shows", async () => {
  const { WORK_ISSUE_COMMENTS_QUERY } = await import(
    pathToFileURL(path.join(__dirname, "automation-work-ops.mjs")).href
  );
  assert.match(WORK_ISSUE_COMMENTS_QUERY, /\bbody bodyText\b/u);
});

test("explore and research count a comment that GitHub returns empty", async () => {
  const { shown, notShown } = await stage(LANES[1], [null, comment(REPORTER, "x")]);
  assert.deepEqual(shown, ["x"]);
  assert.equal(notShown, 1);
});

test("explore and research get the details of a comment", async () => {
  const { comments } = await stage(LANES[1], [comment(REPORTER, "x")]);
  assert.deepEqual(comments, [
    {
      id: 1,
      author: "reporter",
      author_type: "User",
      created_at: "2026-12-10T01:00:00Z",
      body: "x",
    },
  ]);
});

test("triage still checks every comment for an earlier run", async () => {
  const { dedupFile } = await stage(LANES[0], [comment(OUTSIDER, "text")]);
  const { comments } = JSON.parse(fs.readFileSync(dedupFile, "utf8"));
  assert.deepEqual(
    comments.map(({ body }) => body),
    ["text"],
  );
});

test("the agents are told what comments_not_shown means", () => {
  const capabilities = path.join(__dirname, "../../packages/automation-core/src/capabilities");
  for (const file of [
    "work-triage/work-triage.md",
    "exploration/explore.md",
    "research/research.md",
  ]) {
    const text = fs.readFileSync(path.join(capabilities, file), "utf8");
    assert.ok(text.includes("`comments_not_shown`"), file);
  }
});

test("the work lane escapes the agent's pull request title", async () => {
  const { publishWork } = await import(
    pathToFileURL(path.join(__dirname, "../actions/publish-work-result/publish.mjs")).href
  );
  const dir = makeTemporaryDirectory("work-title-");
  const write = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const titles = [];
  const publish = async (pr_title) => {
    write("result.json", JSON.stringify({ status: "ready", pr_title }));
    await publishWork({
      github: {
        rest: {
          pulls: {
            list: async () => ({ data: [] }),
            create: async ({ title }) => {
              titles.push(title);
              return { data: { number: 8 } };
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
      core: { info() {}, warning() {}, setOutput() {} },
      env: {
        SELECTED_ISSUE: "7",
        ARTIFACT_NAME: "result.json",
        OUTPUT_DIR: dir,
        PUSHED: "true",
        BRANCH: "work/7",
        NORMALIZED_BODY_FILE: write("body.md", "Body"),
        SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      },
    });
  };
  await publish("fix: greet @someone\nand more");
  await publish("fix(core): keep plain titles");
  await publish("fix(parser): handle --> in input");
  await publish(undefined);
  assert.deepEqual(titles, [
    "fix: greet @\u200Bsomeone and more",
    "fix(core): keep plain titles",
    "fix(parser): handle --> in input",
    "feat: resolve issue #7",
  ]);
});

test("unblock runs for one pull request coalesce without queue: max", () => {
  const { concurrency } = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/unblock-pull-request.yml"), "utf8"),
  );
  const groupFor = (number, runId) =>
    evaluateTemplate(concurrency.group, {
      github: { event_name: "workflow_run", run_id: runId },
      inputs: { "pr-number": number },
    });
  assert.equal(groupFor("7", 1), groupFor("7", 2));
  assert.notEqual(groupFor("7", 1), groupFor("8", 1));
  assert.deepEqual(Object.keys(concurrency), ["group", "cancel-in-progress"]);
  assert.equal(concurrency["cancel-in-progress"], false);
});
