import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkQueueHolds, parseOptions } from "./check.mjs";

const SHA = "a".repeat(40);
const MG_REF = `refs/heads/gh-readonly-queue/main/pr-20-${SHA}`;

function makeNode(position, pr) {
  return {
    position,
    pullRequest: {
      number: pr.number,
      body: pr.body ?? "",
      labels: pr.labels ?? { totalCount: 0, nodes: [] },
      author: pr.author ?? { __typename: "User" },
      closingIssuesReferences: pr.closingIssuesReferences ?? {
        totalCount: 0,
        nodes: [],
      },
    },
  };
}

function makeQueue(nodes, totalCount = nodes.length) {
  return {
    data: {
      repository: {
        mergeQueue: {
          entries: { totalCount, nodes },
        },
      },
    },
  };
}

describe("check-queue-holds", () => {
  test("passes when own PR and upstream PR carry no hold labels", () => {
    const options = parseOptions("{}", "do-not-merge,human-gated");
    const gh = {
      queryMergeQueue() {
        return makeQueue([
          makeNode(1, { number: 15 }),
          makeNode(2, { number: 20 }),
        ]);
      },
      rest() {
        return [];
      },
    };
    const res = checkQueueHolds({
      gh,
      githubRef: MG_REF,
      repository: "acme/app",
      options,
    });
    assert.equal(res.held, false);
    assert.deepEqual(res.checkedPrs, [15, 20]);
  });

  test("blocks merge group when an upstream PR carries a hold label", () => {
    const options = parseOptions("{}", "do-not-merge,human-gated");
    const gh = {
      queryMergeQueue() {
        return makeQueue([
          makeNode(1, {
            number: 15,
            labels: { totalCount: 1, nodes: [{ name: "do-not-merge" }] },
          }),
          makeNode(2, { number: 20 }),
        ]);
      },
      rest() {
        return [];
      },
    };
    const res = checkQueueHolds({
      gh,
      githubRef: MG_REF,
      repository: "acme/app",
      options,
    });
    assert.equal(res.held, true);
    assert.match(res.findings[0], /upstream of #20/u);
    assert.match(res.findings[0], /do-not-merge/u);
  });

  test("fails closed when queue is truncated or own PR is missing", () => {
    const options = parseOptions("{}", "do-not-merge");
    const gh = {
      queryMergeQueue() {
        return makeQueue([makeNode(1, { number: 20 })], 2);
      },
    };
    assert.throws(
      () =>
        checkQueueHolds({
          gh,
          githubRef: MG_REF,
          repository: "acme/app",
          options,
        }),
      /could not be validated/u,
    );
  });

  test("enforces kill switch, app issue linkage, and untrusted timeline removal", () => {
    const options = parseOptions(
      JSON.stringify({
        "kill-switch-active": true,
        "automation-app-id": 777,
        "require-linked-issue-for-app": true,
        "check-linked-issue-trust": true,
        "trusted-human-ids": [101],
      }),
      "do-not-merge",
    );
    const gh = {
      queryMergeQueue() {
        return makeQueue([
          makeNode(1, {
            number: 20,
            author: { __typename: "Bot", databaseId: 777 },
            closingIssuesReferences: {
              totalCount: 1,
              nodes: [
                {
                  number: 5,
                  repository: { nameWithOwner: "acme/app" },
                  labels: { totalCount: 0, nodes: [] },
                },
              ],
            },
          }),
        ]);
      },
      rest(endpoint) {
        if (endpoint.includes("/issues/5/timeline")) {
          return [
            {
              event: "unlabeled",
              label: { name: "untrusted-input" },
              actor: { type: "User", id: 999 },
              performed_via_github_app: null,
            },
          ];
        }
        return [];
      },
    };
    const res = checkQueueHolds({
      gh,
      githubRef: MG_REF,
      repository: "acme/app",
      options,
    });
    assert.equal(res.held, true);
    assert.equal(res.findings.length, 2);
    assert.match(res.findings[0], /kill switch/u);
    assert.match(res.findings[1], /untrusted label removed/u);
  });

  test("allows automation PR changing only baseline-only-files without issue link", () => {
    const options = parseOptions(
      JSON.stringify({
        "automation-app-id": 777,
        "require-linked-issue-for-app": true,
        "baseline-only-files": ["baselines/ratchet.json"],
      }),
      "do-not-merge",
    );
    const gh = {
      queryMergeQueue() {
        return makeQueue([
          makeNode(1, {
            number: 20,
            author: { __typename: "Bot", databaseId: 777 },
          }),
        ]);
      },
      rest(endpoint) {
        if (endpoint === "repos/acme/app/pulls/20") {
          return { changed_files: 1 };
        }
        if (endpoint.includes("/pulls/20/files")) {
          return [{ filename: "baselines/ratchet.json" }];
        }
        return [];
      },
    };
    const res = checkQueueHolds({
      gh,
      githubRef: MG_REF,
      repository: "acme/app",
      options,
    });
    assert.equal(res.held, false);
  });

  test("rejects automation PR with multiple Refs fallback lines under require-linked-issue-for-app", () => {
    const options = parseOptions(
      JSON.stringify({
        "automation-app-id": 777,
        "require-linked-issue-for-app": true,
      }),
      "do-not-merge",
    );
    const gh = {
      queryMergeQueue() {
        return makeQueue([
          makeNode(1, {
            number: 20,
            body: "Refs: #10\nRefs: #11\n",
            author: { __typename: "Bot", databaseId: 777 },
          }),
        ]);
      },
      rest() {
        return [];
      },
    };
    const res = checkQueueHolds({
      gh,
      githubRef: MG_REF,
      repository: "acme/app",
      options,
    });
    assert.equal(res.held, true);
    assert.match(res.findings[0], /must link exactly one issue/u);
  });
});
