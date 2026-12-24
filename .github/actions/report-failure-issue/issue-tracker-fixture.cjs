"use strict";

const RUN_URL = "https://github.com/o/r/actions/runs/42";

function issueTracker(issues = []) {
  const comments = [];
  const writes = [];
  const github = {
    hook: { after() {}, error() {} },
    paginate: async (list, args) => list(args),
    rest: {
      issues: {
        listForRepo: () => issues.filter((issue) => (issue.state ?? "open") === "open"),
        listComments: ({ issue_number: number }) =>
          comments.filter((comment) => comment.issue_number === number),
        create: async (args) => {
          writes.push(["create", args.title]);
          issues.push({ number: issues.length + 1, ...args });
          return { data: { number: issues.length } };
        },
        createComment: async (args) => {
          writes.push(["comment", args.issue_number]);
          comments.push(args);
        },
        update: async ({ issue_number: number, state }) => {
          writes.push([state, number]);
          issues.find((issue) => issue.number === number).state = state;
        },
      },
    },
  };
  const context = {
    repo: { owner: "o", repo: "r" },
    serverUrl: "https://github.com",
    runId: 42,
  };
  const core = { setOutput() {}, warning() {} };
  return { issues, comments, writes, client: { github, context, core } };
}

module.exports = { RUN_URL, issueTracker };
