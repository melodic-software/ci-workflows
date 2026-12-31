"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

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
const chatter = (count, author = OUTSIDER) =>
  Array.from({ length: count }, () => ({ author, body: "x" }));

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
  labels: [{ name: "run:implement" }],
  fieldValues: [{ name: "agent-ready", field: WORK_STATUS }],
  ...overrides,
});

const argumentOf = (query, field) =>
  Number(new RegExp(`${field}\\(last: (\\d+)`, "u").exec(query)?.[1] ?? 0);

function githubWith(issue, { pulls = [], unreadable = false, others = [] } = {}) {
  const node = (query, shown = issue) => ({
    ...shown,
    labels: { nodes: shown.labels },
    issueFieldValues: { nodes: shown.fieldValues },
    timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: shown.events },
    comments: {
      totalCount: shown.comments.length,
      nodes: shown.comments.slice(-argumentOf(query, "comments")),
      pageInfo: { hasPreviousPage: false },
    },
  });
  return {
    graphql: async (query, { cursor } = {}) => {
      if (query.includes("issues(states: OPEN")) {
        return {
          repository: {
            issues: {
              pageInfo: { hasNextPage: false },
              nodes: [issue, ...others]
                .filter(({ state }) => state !== "CLOSED")
                .map((shown) => node(query, shown)),
            },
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
              pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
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
            user: {
              type: issue.author.__typename,
              login: issue.author.login,
              id: issue.author.databaseId,
            },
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
  const ops = await import(`./${file}`);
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
      STANDARDS_DIR,
      PAYLOAD_FILE: payload,
      CONTEXT_DIR: dir,
      SELECTED_ISSUE: "7",
      RUN_ATTEMPT: "1",
      ...env,
    },
    now: () => Date.parse(at(5)),
  });
  const file_ = name === "stageWorkContext" ? path.join(dir, "context.json") : payload;
  return { ...JSON.parse(fs.readFileSync(file_, "utf8")), messages };
}

module.exports = {
  OUTSIDER,
  MEMBER,
  WORK_STATUS,
  at,
  marked,
  chatter,
  readyIssue,
  githubWith,
  runStep,
};
