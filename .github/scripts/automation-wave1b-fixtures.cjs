"use strict";

const readyIssue = (number, overrides = {}) => ({
  number,
  author: { __typename: "User", login: "member" },
  authorAssociation: "MEMBER",
  labels: { nodes: [] },
  issueFieldValues: {
    nodes: [{ name: "agent-ready", field: { name: "Work status" } }],
  },
  comments: { nodes: [] },
  ...overrides,
});

const queueGithub = (nodes) => ({
  rest: { pulls: { list: async () => ({ data: [] }) } },
  graphql: async () => ({
    repository: {
      issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
    },
  }),
});

const repoContext = (extra = {}) => ({
  repo: { owner: "melodic-software", repo: "ci-workflows" },
  ...extra,
});

const silentCore = { setOutput: () => {}, info: () => {} };

const now = () => Date.parse("2026-12-13T18:00:00Z");

module.exports = { now, queueGithub, readyIssue, repoContext, silentCore };
