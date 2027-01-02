"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeListFile } = require("./check-trusted-trigger-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const FLAG = pathToFileURL(path.join(__dirname, "../actions/label-outside-actor/flag.mjs")).href;
const PERSON = { id: 101, kind: "human", login: "owner-user" };
const APP = { id: 201, kind: "bot", login: "some-app[bot]" };
const LABEL = "security: outside-actor";
const outsider = { id: 999, login: "someone", type: "User" };
const issueOpened = (user, over = {}) => ({
  action: "opened",
  sender: user,
  issue: { number: 7, user, author_association: "NONE" },
  ...over,
});

async function run(payload, { env = {}, comments = [], failing, environment } = {}) {
  const { main } = await import(FLAG);
  const dir = makeTemporaryDirectory("outside-actor-");
  const event = path.join(dir, "event.json");
  fs.writeFileSync(event, JSON.stringify(payload));
  const [posts, lines] = [{}, []];
  const status = await main({
    env: {
      GITHUB_REPOSITORY: "acme/repo",
      GITHUB_EVENT_NAME: "issues",
      GITHUB_EVENT_PATH: event,
      TRUSTED_ACTORS_PATH: makeListFile(dir, [PERSON, APP]),
      ...env,
    },
    github: async (method, apiPath, body) => {
      if (apiPath === "/repos/acme/repo/pulls/7") {
        return { base: { ref: "main", repo: { default_branch: "main" } } };
      }
      if (apiPath === "/repos/acme/repo/environments/merge-approval") {
        if (typeof environment === "number") {
          throw Object.assign(new Error(`status ${environment}`), { status: environment });
        }
        return environment;
      }
      if (method === "GET") return comments;
      if (failing && apiPath.endsWith(failing)) throw new Error("down");
      posts[apiPath.replace("/repos/acme/repo/issues/7/", "")] = body;
      return {};
    },
    isStatusRequired: () => true,
    log: (line) => lines.push(line),
  });
  return { status, posts, line: lines.join("\n") };
}

const PREFIX = "security-outside-actor:";

test("an outside author gets the label and one comment", async () => {
  const first = await run(issueOpened(outsider));
  assert.equal(first.status, 0);
  assert.deepEqual(first.posts.labels, { labels: [LABEL] });
  assert.match(first.posts.comments.body, /^<!-- security-outside-actor actor=999 -->/u);
  assert.equal(first.line, `::warning::${PREFIX} #7 outside actor id 999 commented`);

  const own = { user: { id: 41898282, type: "Bot" }, body: first.posts.comments.body };
  const second = await run(issueOpened(outsider), { comments: [own] });
  assert.equal(second.posts.comments, undefined);
  assert.equal(second.line, `::warning::${PREFIX} #7 outside actor id 999 labeled`);
});

test("a pull request also gets the hold label, under the names the caller sets", async () => {
  const pull = { number: 7, user: outsider, author_association: "NONE" };
  const { posts } = await run(
    { action: "opened", sender: outsider, pull_request: pull },
    {
      env: {
        GITHUB_EVENT_NAME: "pull_request_target",
        OUTSIDE_ACTOR_LABEL: "outside",
        NEEDS_HUMAN_LABEL: "hold",
      },
    },
  );
  assert.deepEqual(posts.labels, { labels: ["outside", "hold"] });
});

const ACTIVE = {
  protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }],
};
const ACTIONS = { id: 41898282, type: "Bot", login: "github-actions[bot]" };
const pullOpened = {
  action: "opened",
  sender: outsider,
  pull_request: { number: 7, user: outsider, author_association: "NONE" },
};
const onPull = (environment, comments = []) => ({
  environment,
  comments,
  env: { GITHUB_EVENT_NAME: "pull_request_target", GITHUB_TOKEN: "token" },
});
const findDemand = async (body) => {
  const { findApprovalDemand } = await import("#automation-core/code-hosting");
  return findApprovalDemand([{ user: ACTIONS, body }]);
};

test("where a person approves merges, a pull request gets one demand and no label", async () => {
  const first = await run(pullOpened, onPull(ACTIVE));
  assert.equal(first.status, 0);
  assert.deepEqual(Object.keys(first.posts), ["comments"]);
  const { body } = first.posts.comments;
  const demand = await findDemand(body);
  assert.equal(demand.source, "outside-actor");
  assert.ok(body.includes(demand.reason));

  const again = await run(pullOpened, onPull(ACTIVE, [{ user: ACTIONS, body }]));
  assert.deepEqual(again.posts, {});

  const older = { user: ACTIONS, body: "<!-- security-outside-actor actor=999 -->" };
  const upgraded = await run(pullOpened, onPull(ACTIVE, [older]));
  assert.notEqual(await findDemand(upgraded.posts.comments.body), undefined);
});

test("where nobody approves merges, a pull request keeps both labels", async () => {
  for (const [environment, warns] of [
    [404, false],
    [403, true],
    [{ protection_rules: [] }, false],
  ]) {
    const { posts, line } = await run(pullOpened, onPull(environment));
    assert.deepEqual(posts.labels, { labels: [LABEL, "needs-human"] });
    assert.equal(await findDemand(posts.comments.body), undefined);
    assert.equal(line.includes("give the job actions: read"), warns);
  }
});

test("an issue keeps its label where a person approves merges", async () => {
  const { posts } = await run(issueOpened(outsider), {
    environment: ACTIVE,
    env: { GITHUB_TOKEN: "token" },
  });
  assert.deepEqual(posts.labels, { labels: [LABEL] });
  assert.equal(await findDemand(posts.comments.body), undefined);
});

test("a listed author and an event of no interest change nothing", async () => {
  const listed = await run(issueOpened({ id: PERSON.id, login: PERSON.login, type: "User" }));
  assert.deepEqual(listed, {
    status: 0,
    posts: {},
    line: `${PREFIX} #7 author id 101 is trusted; nothing changed`,
  });
  const skipped = await run(issueOpened(outsider), { env: { GITHUB_EVENT_NAME: "push" } });
  assert.equal(
    skipped.line,
    `${PREFIX} event does not require outside-actor processing; nothing changed`,
  );
});

const unlabeled = (sender) => ({
  action: "unlabeled",
  label: { name: LABEL },
  sender,
  issue: { number: 7, user: outsider },
});

test("only a listed person may remove the label", async () => {
  const allowed = await run(unlabeled({ id: PERSON.id, type: "User" }));
  assert.deepEqual(allowed, {
    status: 0,
    posts: {},
    line: `${PREFIX} #7 listed person id 101 removed ${LABEL}; nothing changed`,
  });
  for (const sender of [outsider, { id: APP.id, type: "Bot" }]) {
    const { posts, line } = await run(unlabeled(sender));
    assert.deepEqual(posts.labels, { labels: [LABEL] });
    assert.match(posts.comments.body, new RegExp(`removed-by=${sender.id} -->`, "u"));
    assert.equal(
      line,
      `::warning::${PREFIX} #7 id ${sender.id} is not a listed person; ${LABEL} restored and commented`,
    );
  }
});

test("an old label that an outsider takes off a pull request becomes a demand", async () => {
  const removal = { ...unlabeled(outsider), issue: undefined, pull_request: { number: 7 } };
  const { posts } = await run(removal, onPull(ACTIVE));
  assert.deepEqual(Object.keys(posts), ["comments"]);
  assert.match(posts.comments.body, /a person must approve the pull request/u);
  assert.equal((await findDemand(posts.comments.body)).source, "outside-actor");
});

test("an unreadable list trusts nobody", async () => {
  const sender = { id: PERSON.id, type: "User" };
  const { posts, line } = await run(unlabeled(sender), { env: { TRUSTED_ACTORS_PATH: "/absent" } });
  assert.deepEqual(posts.labels, { labels: [LABEL] });
  assert.match(line, /^::warning::security-outside-actor: Trusted accounts could not be read/u);
});

test("a malformed repository, an event without a number and a failed write are errors", async () => {
  const cases = [
    [issueOpened(outsider), { env: { GITHUB_REPOSITORY: "x" } }, "GITHUB_REPOSITORY is malformed"],
    [
      issueOpened(outsider, { issue: { user: outsider } }),
      {},
      "the event names no issue or pull request this workflow handles",
    ],
    [
      { ...unlabeled(outsider), issue: {} },
      {},
      "the event names no issue or pull request this workflow handles",
    ],
    [issueOpened(outsider), { failing: "labels" }, "flagging #7 failed: down"],
    [unlabeled(outsider), { failing: "comments" }, `restoring ${LABEL} on #7 failed: down`],
  ];
  for (const [payload, options, message] of cases) {
    const { status, line } = await run(payload, options);
    assert.equal(status, 1);
    assert.equal(line, `::error::${PREFIX} ${message}`);
  }
});
