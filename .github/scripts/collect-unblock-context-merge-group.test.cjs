"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  PR_UNBLOCK_CONTEXT_QUERY,
  collectMergeGroupFailingChecks,
  collectUnblockContext,
} = require("../actions/collect-unblock-context/collect.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const SHA_A = "a".repeat(40);

test("PR_UNBLOCK_CONTEXT_QUERY queries mergeable/mergeStateStatus and collectUnblockContext falls back to merge_group checks via failedHeadSha", async () => {
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bmergeable\b/u);
  assert.match(PR_UNBLOCK_CONTEXT_QUERY, /\bmergeStateStatus\b/u);

  const dir = makeTemporaryDirectory("unblock-merge-group-sha-");
  const failedHeadSha = "b".repeat(40);
  const mergeGroupBaseSha = "c".repeat(40);
  const listForRefCalls = [];
  let listJobsCalled = false;
  try {
    const payloadFile = path.join(dir, "eval.json");
    const github = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            headRefOid: SHA_A,
            headRefName: "feat/queue-pr",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "BEHIND",
            headRepository: { nameWithOwner: "acme/demo" },
            baseRepository: { nameWithOwner: "acme/demo" },
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        checks: {
          listForRef: async ({ ref }) => {
            listForRefCalls.push(ref);
            if (ref === SHA_A) {
              return {
                data: {
                  check_runs: [
                    { id: 1, name: "Unit Tests", conclusion: "success" },
                  ],
                },
              };
            }
            if (ref === failedHeadSha) {
              return {
                data: {
                  check_runs: [
                    {
                      id: 901,
                      name: "Queue Integration",
                      conclusion: "failure",
                      app: { slug: "github-actions" },
                      details_url:
                        "https://github.com/acme/demo/actions/runs/500/job/701",
                      output: { title: "", summary: "" },
                    },
                  ],
                },
              };
            }
            return { data: { check_runs: [] } };
          },
          listAnnotations: async () => ({
            data: [
              { annotation_level: "failure", message: "Merge conflict in API" },
            ],
          }),
        },
        actions: {
          listJobsForWorkflowRun: async () => {
            listJobsCalled = true;
            return { data: { jobs: [] } };
          },
          downloadJobLogsForWorkflowRun: async () => ({
            data: "##[error]Queue integration failed against main",
          }),
        },
      },
    };

    await collectUnblockContext({
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { info: () => {}, setOutput: () => {} },
      env: {
        PR_NUMBER: "22430",
        STANDARDS_DIR,
        EVAL_PAYLOAD_FILE: payloadFile,
        OPTIONS_JSON: JSON.stringify({
          "unblock-enabled": "true",
          "trigger-event": "merge_group",
          "failed-run-id": "50079927212",
          "failed-head-sha": failedHeadSha,
          "merge-group-base-sha": mergeGroupBaseSha,
          "stale-base-sync": "merge",
          "conflict-action": "escalate",
        }),
      },
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(listForRefCalls, [SHA_A, failedHeadSha, "main"]);
    assert.equal(listJobsCalled, false);
    assert.equal(payload.mergeable, "MERGEABLE");
    assert.equal(payload.mergeStateStatus, "BEHIND");
    assert.equal(payload.triggerEvent, "merge_group");
    assert.equal(payload.failedRunId, "50079927212");
    assert.equal(payload.failedHeadSha, failedHeadSha);
    assert.equal(payload.mergeGroupBaseSha, mergeGroupBaseSha);
    assert.equal(payload.staleBaseSync, "merge");
    assert.equal(payload.conflictAction, "escalate");
    assert.equal(payload.ciStatusFailed, true);
    assert.equal(payload.failingChecks.length, 1);
    assert.equal(payload.failingChecks[0].name, "Queue Integration");
    assert.equal(payload.failingChecks[0].source, "merge_group");
    assert.match(payload.failingChecks[0].rawLog, /Queue integration failed/u);
    assert.equal(payload.failingChecks[0].annotations.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("collectMergeGroupFailingChecks falls back to failedRunId workflow jobs when failedHeadSha lookup fails or is empty", async () => {
  const infoMessages = [];
  const failedHeadSha = "d".repeat(40);
  const github = {
    rest: {
      checks: {
        listForRef: async () => {
          throw new Error("No commit found for SHA");
        },
        listAnnotations: async () => ({ data: [] }),
      },
      actions: {
        listJobsForWorkflowRun: async ({ run_id }) => {
          assert.equal(run_id, 50079927212);
          return {
            data: {
              jobs: [
                {
                  id: 801,
                  name: "Passing Job",
                  conclusion: "success",
                  html_url:
                    "https://github.com/acme/demo/actions/runs/50079927212/job/801",
                },
                {
                  id: 802,
                  name: "Contract Suite",
                  conclusion: "failure",
                  html_url:
                    "https://github.com/acme/demo/actions/runs/50079927212/job/802",
                  steps: [
                    { name: "Checkout", conclusion: "success" },
                    { name: "Run contract tests", conclusion: "failure" },
                  ],
                },
              ],
            },
          };
        },
        downloadJobLogsForWorkflowRun: async () => {
          throw new Error("log expired");
        },
      },
    },
  };

  const checks = await collectMergeGroupFailingChecks({
    github,
    repo: { owner: "acme", repo: "demo" },
    core: { info: (msg) => infoMessages.push(msg) },
    headSha: SHA_A,
    failedHeadSha,
    failedRunId: "50079927212",
  });

  assert.equal(checks.length, 1);
  assert.equal(checks[0].name, "Contract Suite");
  assert.equal(checks[0].source, "merge_group");
  assert.equal(checks[0].excerpt, "Failed steps: Run contract tests");
  assert.equal(infoMessages.length, 2);
});

test("collectUnblockContext skips merge_group fallback when PR-head checks already have failures", async () => {
  const dir = makeTemporaryDirectory("unblock-pr-head-wins-");
  const failedHeadSha = "e".repeat(40);
  const listForRefCalls = [];
  try {
    const payloadFile = path.join(dir, "eval.json");
    const github = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            headRefOid: SHA_A,
            headRefName: "feat/demo",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "UNSTABLE",
            headRepository: { nameWithOwner: "acme/demo" },
            baseRepository: { nameWithOwner: "acme/demo" },
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        checks: {
          listForRef: async ({ ref }) => {
            listForRefCalls.push(ref);
            return {
              data: {
                check_runs: [
                  {
                    id: 201,
                    name: "PR Unit Test",
                    conclusion: "failure",
                    output: { title: "1 failed", summary: "unit test failed" },
                  },
                ],
              },
            };
          },
        },
      },
    };

    await collectUnblockContext({
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { info: () => {}, setOutput: () => {} },
      env: {
        PR_NUMBER: "42",
        STANDARDS_DIR,
        EVAL_PAYLOAD_FILE: payloadFile,
        OPTIONS_JSON: JSON.stringify({
          "unblock-enabled": "true",
          "trigger-event": "merge_group",
          "failed-head-sha": failedHeadSha,
          "failed-run-id": "999",
        }),
      },
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(listForRefCalls, [SHA_A, "main"]);
    assert.equal(payload.failingChecks.length, 1);
    assert.equal(payload.failingChecks[0].name, "PR Unit Test");
    assert.equal(payload.failingChecks[0].source, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("collectMergeGroupFailingChecks rejects malformed ids/shas and preserves failed-step excerpt when logs expire alongside annotations", async () => {
  let listForRefCalled = false;
  let listJobsCalled = false;
  const malformedChecks = await collectMergeGroupFailingChecks({
    github: {
      rest: {
        checks: {
          listForRef: async () => {
            listForRefCalled = true;
            return { data: { check_runs: [] } };
          },
        },
        actions: {
          listJobsForWorkflowRun: async () => {
            listJobsCalled = true;
            return { data: { jobs: [] } };
          },
        },
      },
    },
    repo: { owner: "acme", repo: "demo" },
    core: { info: () => {} },
    headSha: SHA_A,
    failedHeadSha: "not-a-valid-sha",
    failedRunId: "50079927212abc",
  });
  assert.deepEqual(malformedChecks, []);
  assert.equal(listForRefCalled, false);
  assert.equal(listJobsCalled, false);

  const checksWithAnnotations = await collectMergeGroupFailingChecks({
    github: {
      rest: {
        checks: {
          listAnnotations: async () => ({
            data: [
              {
                annotation_level: "failure",
                message: "Process completed with exit code 1.",
              },
            ],
          }),
        },
        actions: {
          listJobsForWorkflowRun: async () => ({
            data: {
              jobs: [
                {
                  id: 902,
                  name: "Queue Check",
                  conclusion: "failure",
                  html_url:
                    "https://github.com/acme/demo/actions/runs/50079927212/job/902",
                  steps: [{ name: "Verify schema", conclusion: "failure" }],
                },
              ],
            },
          }),
          downloadJobLogsForWorkflowRun: async () => {
            throw new Error("410 Gone");
          },
        },
      },
    },
    repo: { owner: "acme", repo: "demo" },
    core: { info: () => {} },
    headSha: SHA_A,
    failedHeadSha: "",
    failedRunId: "50079927212",
  });
  assert.equal(checksWithAnnotations.length, 1);
  assert.equal(checksWithAnnotations[0].excerpt, "Failed steps: Verify schema");
  assert.equal(checksWithAnnotations[0].annotations.length, 1);
});
