"use strict";

const CAPTURE = require("./fixtures/resolve-review-scope/pull-request-comments.json");

const captured = CAPTURE.body.data.repository.pullRequest.comments.nodes;
const botNode = captured.find((node) => node.author.login === "github-actions");
const userNode = captured.find((node) => node.author.__typename === "User");

function commentNode({ id, user, body }) {
  const login = user?.login ?? "";
  const bot = /^(.+)\[bot\]$/u.exec(login);
  return {
    ...botNode,
    databaseId: id,
    author: bot
      ? { ...botNode.author, login: bot[1] }
      : { ...userNode.author, login },
    body,
  };
}

function pullRequestPage({ head, changedFiles, comments = [] }, cursor) {
  const start = cursor ? Number(cursor) : 0;
  const data = structuredClone(CAPTURE.body.data);
  const pull = data.repository.pullRequest;
  pull.headRefOid = head;
  pull.changedFiles = changedFiles;
  pull.comments.nodes = comments.slice(start, start + 100).map(commentNode);
  pull.comments.pageInfo = {
    hasNextPage: start + 100 < comments.length,
    endCursor: String(start + 100),
  };
  return data;
}

module.exports = { CAPTURE, commentNode, pullRequestPage };
