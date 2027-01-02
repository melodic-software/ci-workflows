"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const OUTSIDER = { __typename: "User", login: "someone" };
const MEMBER = { __typename: "User", login: "member" };
const WORK_STATUS = { name: "Work status" };
const at = (hour) => `2026-12-10T0${hour}:00:00Z`;
const orderedBy = (actor, hour) => ({
  __typename: "LabeledEvent",
  createdAt: at(hour),
  label: { name: "run:implement" },
  actor,
});
const AD_HOC_RUN = { id: 900, run_attempt: 2, path: ".github/workflows/on-ad-hoc-agent.yml" };
const LANES_REST_BOT = { type: "Bot", login: "melodic-automation-lanes[bot]" };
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
  events: [orderedBy(LISTED_PERSON, 3)],
  comments: [],
  labels: [{ name: "run:implement" }],
  fieldValues: [],
  ...overrides,
});

const argumentOf = (query, field) =>
  Number(new RegExp(`${field}\\(last: (\\d+)`, "u").exec(query)?.[1] ?? 0);

function githubWith(
  issue,
  {
    pulls = [],
    unreadable = false,
    others = [],
    posted = [],
    builds = [],
    adHocArtifact,
    refuseComment,
  } = {},
) {
  const listComments = () => {};
  const listEvents = () => {};
  const shownAs = (number) => [issue, ...others].find((shown) => shown.number === number);
  const node = (query, shown = issue) => ({
    ...shown,
    labels: { nodes: shown.labels },
    issueFieldValues: { nodes: shown.fieldValues },
    labelEvents: { nodes: shown.events },
    timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: shown.events },
    comments: {
      totalCount: shown.comments.length,
      nodes: shown.comments.slice(-argumentOf(query, "comments")),
      pageInfo: { hasPreviousPage: false },
    },
  });
  return {
    paginate: async (endpoint, { issue_number }) => {
      const shown = shownAs(issue_number);
      if (endpoint === listEvents) {
        return shown.events.map(({ createdAt, label }) => ({
          event: "labeled",
          label,
          created_at: createdAt,
        }));
      }
      const restComments = shown.comments.map(({ author, body, createdAt }) => ({
        user: { type: author.__typename, login: author.login },
        body,
        created_at: createdAt,
      }));
      return [...restComments, ...posted.filter(({ number }) => number === issue_number)];
    },
    graphql: async (query, { cursor } = {}) => {
      if (query.includes("closingIssuesReferences")) {
        const nodes = pulls.map(({ number, linked = [] }) => ({
          number,
          closingIssuesReferences: {
            totalCount: linked.length,
            nodes: linked.map(([repo, issueNumber]) => ({
              number: issueNumber,
              repository: { nameWithOwner: repo },
            })),
          },
        }));
        return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } };
      }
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
        listComments,
        listEvents,
        createComment: async ({ issue_number, body }) => {
          if (refuseComment) throw new Error("Resource not accessible by integration");
          posted.push({ number: issue_number, body, user: LANES_REST_BOT, created_at: at(5) });
          return { data: {} };
        },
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
        listWorkflowRunsForRepo: async () => ({
          data: {
            workflow_runs: [
              ...builds.map((number) => ({
                id: 100 + number,
                run_attempt: 1,
                path: ".github/workflows/on-work-implement.yml",
              })),
              ...(adHocArtifact ? [AD_HOC_RUN] : []),
            ],
          },
        }),
        listWorkflowRunArtifacts: async ({ run_id: runId }) => ({
          data: {
            artifacts: [
              {
                name:
                  runId === AD_HOC_RUN.id
                    ? adHocArtifact
                    : `automation-work-context-${runId - 100}-1`,
              },
            ],
          },
        }),
      },
    },
  };
}

async function runStep(file, name, issue, options, env = {}) {
  const ops = await import(`./${file}`);
  const dir = makeTemporaryDirectory("work-intake-");
  const payload = path.join(dir, "payload.json");
  const messages = [];
  const outputs = {};
  await ops[name]({
    github: githubWith(issue, options),
    context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
    core: {
      info: (message) => messages.push(message),
      notice: (message) => messages.push(message),
      warning: (message) => messages.push(message),
      setOutput: (name, value) => {
        outputs[name] = value;
      },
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
  return { ...JSON.parse(fs.readFileSync(file_, "utf8")), messages, outputs };
}

module.exports = {
  OUTSIDER,
  MEMBER,
  WORK_STATUS,
  at,
  orderedBy,
  chatter,
  readyIssue,
  githubWith,
  runStep,
};
