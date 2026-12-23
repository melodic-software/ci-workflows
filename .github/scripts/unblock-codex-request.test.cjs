"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  collectUnblockContext,
} = require("../actions/collect-unblock-context/collect.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const account = (login, databaseId, association, __typename = "User") => ({
  login,
  databaseId,
  association,
  __typename,
});
const MEMBER = account("member", 1, "MEMBER");
const LISTED = account("listed", 2, "CONTRIBUTOR");
const COLLABORATOR = account("guest", 3, "COLLABORATOR");
const STRANGER = account("stranger", 4, "NONE");
const LANES = account("melodic-automation-lanes", 11, "CONTRIBUTOR", "Bot");
const RELEASE = account("melodic-release", 12, "NONE", "Bot");
const WORKFLOWS = account("github-actions", 13, "NONE", "Bot");
const CLAUDE = account("claude", 14, "NONE", "Bot");
const DEPENDABOT = account("dependabot", 15, "CONTRIBUTOR", "Bot");
const LOOKALIKE = account("melodic-impostor", 16, "NONE", "Bot");
const CODEX = account("chatgpt-codex-connector", 17, "NONE", "Bot");
const DELETED = null;

const TRUSTED_LIST = JSON.stringify({
  version: 1,
  actors: [
    { id: 2, login: "listed", kind: "human" },
    { id: 11, login: "melodic-automation-lanes[bot]", kind: "bot" },
    { id: 12, login: "melodic-release[bot]", kind: "bot" },
    { id: 14, login: "claude[bot]", kind: "bot" },
    { id: 15, login: "dependabot[bot]", kind: "bot" },
  ],
});

const at = (minute) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00Z`;
const ASK = "@codex review";
const laneAsk = (words = "review", lane = "code") =>
  `@codex ${words}\n<!-- automation-codex-${lane}-request:${HEAD} -->`;

const post = (author, body, minute = 5, overrides = {}) => ({
  author,
  body,
  createdAt: at(minute),
  edited: false,
  ...overrides,
});

const actor = (who) =>
  who && {
    __typename: who.__typename,
    login: who.login,
    databaseId: who.databaseId,
  };
const restComment = ({ author, body, createdAt, edited }) => ({
  user: author && {
    login: author.login + (author.__typename === "Bot" ? "[bot]" : ""),
    id: author.databaseId,
    type: author.__typename,
  },
  author_association: author?.association ?? "NONE",
  created_at: createdAt,
  updated_at: edited ? at(59) : createdAt,
  body,
});
const graphqlReview = ({ author, body, createdAt, edited }) => ({
  author: actor(author),
  authorAssociation: author?.association ?? "NONE",
  submittedAt: createdAt,
  lastEditedAt: edited ? at(59) : null,
  body,
});

/**
 * Collects one pull request, opened at minute 0, whose Codex review with one
 * open thread came at minute 10, and says what the lane may read of it.
 */
async function collect({
  opener = MEMBER,
  comments = [],
  reviewComments = [],
  reviews = [],
  timeline = [],
  reviewedAt = at(10),
  threadAuthor = CODEX,
  trustedList = TRUSTED_LIST,
  morePages = false,
  historyError,
} = {}) {
  const dir = makeTemporaryDirectory("unblock-codex-request-");
  if (trustedList !== null) {
    const listDir = path.join(dir, "components/trusted-actors");
    fs.mkdirSync(listDir, { recursive: true });
    fs.writeFileSync(path.join(listDir, "trusted-actors.json"), trustedList);
  }
  const payloadFile = path.join(dir, "payload.json");
  const infos = [];
  const warnings = [];
  let historyReads = 0;
  const pageInfo = { hasNextPage: false };
  const codexReview = post(CODEX, "### Codex Review", 10);
  const pullRequest = {
    state: "OPEN",
    headRefOid: HEAD,
    author: actor(opener),
    labels: { pageInfo, nodes: [] },
    commits: { nodes: [] },
    reviewThreads: {
      pageInfo,
      nodes: [
        {
          id: "PRRT_1",
          isResolved: false,
          path: "a.ts",
          line: 1,
          comments: {
            nodes: [
              {
                author: actor(threadAuthor),
                authorAssociation: threadAuthor.association,
                body: "Check the null case",
                pullRequestReview: { submittedAt: reviewedAt },
              },
            ],
          },
        },
      ],
    },
  };
  const history = {
    createdAt: at(0),
    authorAssociation: opener?.association ?? "NONE",
    author: actor(opener),
    reviews: {
      pageInfo: { hasNextPage: morePages },
      nodes: [codexReview, ...reviews].map(graphqlReview),
    },
    timelineItems: { pageInfo, nodes: timeline },
  };
  const rest = {
    issues: { listComments: "listComments" },
    pulls: {
      listReviews: "listReviews",
      listReviewComments: "listReviewComments",
    },
    checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
  };
  const pages = {
    listComments: comments.map(restComment),
    listReviewComments: reviewComments.map(restComment),
    listReviews: [
      {
        id: 1,
        user: restComment(codexReview).user,
        author_association: "NONE",
        state: "CHANGES_REQUESTED",
        submitted_at: reviewedAt,
        body: "Codex wants a change",
      },
    ],
  };
  await collectUnblockContext({
    github: {
      graphql: async (query) => {
        if (!query.includes("READY_FOR_REVIEW_EVENT")) {
          return { repository: { pullRequest } };
        }
        historyReads += 1;
        if (historyError) throw historyError;
        return { repository: { pullRequest: history } };
      },
      paginate: async (name) => pages[name],
      rest,
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info: (message) => infos.push(message),
      warning: (message) => warnings.push(message),
      setOutput: () => {},
    },
    env: {
      PR_NUMBER: "7",
      UNBLOCK_ENABLED: "true",
      REVIEWERS_TRUSTED_BOTS: '["claude","chatgpt-codex-connector"]',
      EVAL_PAYLOAD_FILE: payloadFile,
      STANDARDS_DIR: trustedList === null ? "" : dir,
    },
  });
  const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  return {
    threads: payload.unresolvedThreads.length,
    findings: payload.reviewFindings.length,
    infos,
    warnings,
    historyReads,
  };
}

const readied = (who, minute = 5) => ({
  createdAt: at(minute),
  actor: actor(who),
});
const deletion = (who) => ({ deletedCommentAuthor: actor(who) });

for (const [name, options] of [
  ["a member opened the pull request", {}],
  ["a listed person opened it", { opener: LISTED }],
  ["our lanes app opened it", { opener: LANES }],
  ["our release app opened it", { opener: RELEASE }],
  ["our workflow bot opened it", { opener: WORKFLOWS }],
  ["a member marked it ready", { timeline: [readied(MEMBER)] }],
  ["our lanes app marked it ready", { timeline: [readied(LANES)] }],
  ["a member asked", { comments: [post(MEMBER, ASK)] }],
  [
    "a member edited their request",
    {
      comments: [post(MEMBER, ASK, 5, { edited: true })],
    },
  ],
  ["our lanes app asked", { comments: [post(LANES, laneAsk())] }],
  [
    "our workflow bot asked",
    {
      comments: [post(WORKFLOWS, laneAsk("security review", "security"))],
    },
  ],
  [
    "a stranger wrote without asking Codex",
    {
      comments: [post(STRANGER, "Nice, see @codex-fan")],
    },
  ],
  [
    "a stranger asked only after the review",
    {
      comments: [post(STRANGER, ASK, 11)],
    },
  ],
  [
    "another bot updated its comment",
    {
      comments: [post(CLAUDE, "Done", 5, { edited: true })],
      timeline: [deletion(CLAUDE)],
    },
  ],
  [
    "Codex names itself",
    {
      comments: [post(CODEX, `Comment ${ASK}`, 5, { edited: true })],
    },
  ],
  ["a member deleted a comment", { timeline: [deletion(MEMBER)] }],
  [
    "the trusted list is missing but a member opened it",
    {
      trustedList: null,
    },
  ],
]) {
  test(`unblock reads a Codex review when ${name}`, async () => {
    const run = await collect(options);
    assert.deepEqual(run.infos, []);
    assert.deepEqual([run.threads, run.findings], [1, 1]);
  });
}

for (const [name, options, reason] of [
  [
    "an outside collaborator opened the pull request",
    {
      opener: COLLABORATOR,
    },
    /opening of the pull request by guest \(id 3\)/u,
  ],
  ["a stranger opened it", { opener: STRANGER }, /by stranger \(id 4\)/u],
  ["a deleted account opened it", { opener: DELETED }, /a deleted account/u],
  [
    "an app with a name like ours opened it",
    {
      opener: LOOKALIKE,
    },
    /by melodic-impostor/u,
  ],
  ["another company's app opened it", { opener: CLAUDE }, /by claude/u],
  [
    "an outside collaborator marked it ready",
    {
      timeline: [readied(COLLABORATOR)],
    },
    /ready-for-review event by guest/u,
  ],
  [
    "an outside collaborator asked",
    {
      comments: [post(COLLABORATOR, ASK)],
    },
    /a comment by guest/u,
  ],
  [
    "a stranger asked",
    {
      comments: [post(STRANGER, `please ${ASK}`)],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger asked it by the name of its app",
    {
      comments: [post(STRANGER, "@chatgpt-codex-connector review")],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger asked and then a member did",
    {
      comments: [post(STRANGER, ASK, 5), post(MEMBER, ASK, 6)],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger asked in a review thread",
    {
      reviewComments: [post(STRANGER, ASK)],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger asked in a review",
    {
      reviews: [post(STRANGER, ASK)],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger edited a comment",
    {
      comments: [post(STRANGER, "Thanks", 5, { edited: true })],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger edited a review",
    {
      reviews: [post(STRANGER, "Thanks", 5, { edited: true })],
    },
    /a comment by stranger/u,
  ],
  [
    "a stranger deleted a comment",
    {
      timeline: [deletion(STRANGER)],
    },
    /a deleted comment by stranger/u,
  ],
  [
    "our bot repeats somebody's request",
    {
      comments: [post(WORKFLOWS, `They wrote: ${ASK}`)],
    },
    /a comment by github-actions/u,
  ],
  [
    "another company's bot asked",
    {
      comments: [post(CLAUDE, laneAsk())],
    },
    /a comment by claude/u,
  ],
  [
    "nobody asked since the review before it",
    {
      reviews: [post(CODEX, "### Codex Review", 8)],
    },
    /no request since the previous Codex review/u,
  ],
  ["the review has no time", { reviewedAt: null }, /has no time/u],
  [
    "the history runs past one page",
    {
      morePages: true,
    },
    /could not be read: .*more than 100/u,
  ],
  [
    "the history cannot be read",
    {
      historyError: new Error("not accessible"),
    },
    /could not be read: not accessible/u,
  ],
  [
    "the trusted list is missing and our app opened it",
    {
      opener: LANES,
      trustedList: null,
    },
    /by melodic-automation-lanes/u,
  ],
]) {
  test(`unblock leaves out a Codex review when ${name}`, async () => {
    const run = await collect(options);
    assert.deepEqual([run.threads, run.findings], [0, 0]);
    assert.equal(run.infos.length, 2);
    assert.match(run.infos[0], /^Left out Codex thread PRRT_1: /u);
    assert.match(run.infos[1], /^Left out Codex review 1: /u);
    for (const message of run.infos) assert.match(message, reason);
  });
}

test("a member's new request counts after an earlier Codex review", async () => {
  for (const ask of [ASK, "@chatgpt-codex-connector review"]) {
    const run = await collect({
      comments: [post(MEMBER, ask, 9)],
      reviews: [post(CODEX, "### Codex Review", 8)],
    });
    assert.equal(run.threads, 1, ask);
  }
});

test("a missing trusted list is reported", async () => {
  const run = await collect({ trustedList: null });
  assert.equal(run.warnings.length, 1);
  assert.match(run.warnings[0], /^Trusted accounts could not be read: /u);
});

test("the request check reads the history once, also when that fails", async () => {
  assert.equal((await collect()).historyReads, 1);
  const failing = await collect({ historyError: new Error("not accessible") });
  assert.equal(failing.historyReads, 1);
});

test("a Dependabot pull request keeps its open thread, which keeps the lane off it", async () => {
  const run = await collect({ opener: DEPENDABOT });
  assert.deepEqual([run.threads, run.historyReads], [1, 0]);
});

test("the request check leaves the threads of members and other reviewers alone", async () => {
  for (const threadAuthor of [MEMBER, CLAUDE, LANES]) {
    const run = await collect({ opener: STRANGER, threadAuthor });
    assert.equal(run.threads, 1, threadAuthor.login);
  }
});

test("the collector gets the trusted list, and runs without it", () => {
  const { steps } = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  ).jobs["resolve-unblock"];
  const ids = steps.map(({ id }) => id);
  const standards = steps[ids.indexOf("standards")];
  const collector = steps[ids.indexOf("collect")];
  assert.ok(ids.indexOf("standards") < ids.indexOf("collect"));
  assert.equal(standards.uses, "$/.github/actions/download-standards");
  assert.equal(standards["continue-on-error"], true);
  assert.equal(
    collector.with["standards-dir"],
    `\${{ steps.standards.outputs.path }}`,
  );
  const action = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/collect-unblock-context/action.yml"),
      "utf8",
    ),
  );
  assert.equal(
    action.runs.steps[0].env.STANDARDS_DIR,
    `\${{ inputs.standards-dir }}`,
  );
});
