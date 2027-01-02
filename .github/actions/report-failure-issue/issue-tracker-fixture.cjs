"use strict";

const BOT = { type: "Bot", login: "github-actions[bot]" };
const RUN_URL = "https://github.com/o/r/actions/runs/42";

function issueTracker(issues = []) {
  const comments = [];
  const writes = [];
  const github = {
    hook: { after() {}, error() {} },
    paginate: async (list, args) => list(args),
    rest: {
      issues: {
        listForRepo: ({ labels, state, creator }) =>
          issues.filter(
            (issue) =>
              (issue.state ?? "open") === state &&
              (!creator || issue.user.login === creator) &&
              (!labels || (issue.labels ?? []).includes(labels)),
          ),
        listComments: ({ issue_number: number }) =>
          comments.filter((comment) => comment.issue_number === number),
        create: async (args) => {
          writes.push(["create", args.title]);
          issues.push({ number: issues.length + 1, user: BOT, ...args });
          return { data: { number: issues.length } };
        },
        createComment: async (args) => {
          writes.push(["comment", args.issue_number]);
          comments.push({ user: BOT, ...args });
        },
        update: async ({ issue_number: number, state, body }) => {
          writes.push([state ?? "updated", number]);
          const issue = issues.find((candidate) => candidate.number === number);
          if (state !== undefined) issue.state = state;
          if (body !== undefined) issue.body = body;
        },
      },
    },
  };
  const context = {
    repo: { owner: "o", repo: "r" },
    serverUrl: "https://github.com",
    runId: 42,
    runAttempt: 1,
  };
  const core = { setOutput() {}, warning() {} };
  return { issues, comments, writes, client: { github, context, core } };
}

module.exports = { RUN_URL, issueTracker };
