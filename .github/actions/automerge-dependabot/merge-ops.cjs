// @ts-check
"use strict";

/** @import { GitHubClient, MergeVariables } from "./types.ts" */

const ARM = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const ARM_SQUASH = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const MERGE_SQUASH = `mutation($id: ID!, $head: GitObjectID!) {
  mergePullRequest(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const DISARM = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId }
}`;

/** @param {GitHubClient} app */
function createMergeOps(app) {
  /** @param {string} query @returns {(variables: MergeVariables) => Promise<unknown>} */
  const mutation = (query) => (variables) => app.graphql(query, variables);
  return {
    armQueue: mutation(ARM),
    armSquash: mutation(ARM_SQUASH),
    enqueue: mutation(ENQUEUE),
    mergeSquash: mutation(MERGE_SQUASH),
    /** @param {string} id */
    disarm: (id) => app.graphql(DISARM, { id }),
  };
}

module.exports = { createMergeOps };
