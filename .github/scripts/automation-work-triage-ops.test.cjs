"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const context = { repo: { owner: "acme", repo: "demo" } };
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("stageWorkTriageContext writes the facts of an issue with few fields", async () => {
  const { stageWorkTriageContext } = await import("./automation-work-triage-ops.mjs");
  const dir = makeTemporaryDirectory("triage-context-");
  const inDir = (name) => path.join(dir, name);
  const warnings = [];
  const stage = async (issue) => {
    await stageWorkTriageContext({
      github: {
        rest: { issues: { get: async () => ({ data: issue }) } },
        graphql: async () => ({
          repository: {
            issue: {
              comments: { nodes: [{ id: "c", user: { login: "x", type: "User" } }] },
              closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
            },
          },
        }),
      },
      context,
      core: { warning: (message) => warnings.push(message), setOutput() {} },
      env: {
        STANDARDS_DIR,
        ISSUE_NUMBER: "7",
        CONTEXT_DIR: dir,
        DEDUP_INPUT_FILE: inDir("dedup.json"),
        PRECHECK_INPUT_FILE: inDir("precheck.json"),
        ADMISSION_INPUT_FILE: inDir("admission.json"),
        SCOPE_MEMORY_PATHS: "{",
      },
    });
    return ["dedup", "precheck", "admission"].map((name) => readJson(inDir(`${name}.json`)));
  };

  const [dedup, precheck, admission] = await stage({ number: 7, html_url: " " });
  const url = "https://github.com/acme/demo/issues/7";
  const facts = { issueNumber: 7, title: "", state: "open", url };
  assert.deepEqual(dedup, {
    ...facts,
    body: "",
    linkedPullRequestNumbers: [],
    comments: [
      {
        id: "c",
        authorLogin: "x",
        authorType: "User",
        authorTrusted: false,
        body: "",
        createdAt: "",
        updatedAt: "",
      },
    ],
  });
  const author = { authorLogin: "", authorTrusted: false };
  const typed = { ...facts, ...author, issueTypeName: "", labels: [] };
  assert.deepEqual(precheck, { ...typed, authorType: "User" });
  assert.deepEqual(admission, {
    ...typed,
    body: "",
    needsHuman: false,
    scopeMemoryPaths: [".out-of-scope/", "SCOPE.md"],
  });
  assert.deepEqual(warnings, []);

  const [withUrl] = await stage({ number: 7, html_url: " https://x/7 " });
  assert.equal(withUrl.url, "https://x/7");
});

async function stageWithLinks(closedByPullRequestsReferences) {
  const { stageWorkTriageContext } = await import("./automation-work-triage-ops.mjs");
  const dir = makeTemporaryDirectory("triage-links-");
  const DEDUP_INPUT_FILE = path.join(dir, "dedup.json");
  await stageWorkTriageContext({
    github: {
      rest: { issues: { get: async () => ({ data: { number: 7 } }) } },
      graphql: async () => ({
        repository: { issue: { comments: { nodes: [] }, closedByPullRequestsReferences } },
      }),
    },
    context,
    core: { warning() {}, setOutput() {} },
    env: { STANDARDS_DIR, ISSUE_NUMBER: "7", CONTEXT_DIR: dir, DEDUP_INPUT_FILE },
  });
  return readJson(DEDUP_INPUT_FILE).linkedPullRequestNumbers;
}

const linkedPull = (number, overrides = {}) => ({
  number,
  state: "OPEN",
  authorAssociation: "NONE",
  author: { __typename: "User", login: "someone", databaseId: 999 },
  headRepository: { nameWithOwner: "Acme/Demo" },
  repository: { nameWithOwner: "acme/demo" },
  ...overrides,
});

test("triage counts the open pull requests that GitHub links to the issue", async () => {
  const fork = { headRepository: { nameWithOwner: "someone/demo" } };
  const nodes = [
    linkedPull(1),
    linkedPull(2, { state: "MERGED" }),
    linkedPull(3, { state: "CLOSED" }),
    linkedPull(4, fork),
    linkedPull(5, { headRepository: null }),
    linkedPull(6, { ...fork, authorAssociation: "MEMBER" }),
    linkedPull(7, { repository: { nameWithOwner: "acme/other" } }),
  ];
  assert.deepEqual(await stageWithLinks({ totalCount: nodes.length, nodes }), [1, 6]);
});

test("triage stops when GitHub does not give every linked pull request", async () => {
  await assert.rejects(
    stageWithLinks({ totalCount: 2, nodes: [linkedPull(1)] }),
    /did not return every pull request linked to acme\/demo#7/u,
  );
});

test("the existing-fix check takes the merged pull requests that GitHub links to the issue", async () => {
  const { fetchPrecheckContext } = await import("./automation-precheck-fetch.mjs");
  const PRECHECK_INPUT = path.join(makeTemporaryDirectory("precheck-"), "input.json");
  const nodes = [
    linkedPull(1),
    linkedPull(2, { state: "MERGED", mergeCommit: { oid: "abc" } }),
    linkedPull(3, { state: "MERGED", repository: { nameWithOwner: "acme/other" } }),
  ];
  const asked = [];
  const fetchWith = (totalCount) =>
    fetchPrecheckContext({
      github: {
        graphql: async (_query, variables) => {
          asked.push(variables);
          return {
            repository: { issue: { closedByPullRequestsReferences: { totalCount, nodes } } },
          };
        },
      },
      context,
      env: { SELECTED_ISSUE: "7", PRECHECK_INPUT },
    });
  await fetchWith(3);
  assert.deepEqual(asked, [{ ...context.repo, number: 7 }]);
  assert.deepEqual(readJson(PRECHECK_INPUT), {
    mergedPullRequests: [{ number: 2, mergeCommitSha: "abc" }],
  });
  await assert.rejects(fetchWith(4), /did not return every pull request linked/u);
});

test("applyWorkTriage reports a stage that applied nothing", async () => {
  const { applyWorkTriage } = await import("./automation-work-triage-ops.mjs");
  const SUMMARY_PAYLOAD = path.join(makeTemporaryDirectory("triage-skip-"), "summary.json");
  for (const [status, summary, env] of [
    ["fail", /returned no output/u, { ENABLED: "true" }],
    ["skip", /^skipped$/u, { ENABLED: "true", TRIAGE_RESULT: "skipped" }],
    ["skip", /^skipped$/u, { ENABLED: "false" }],
    ["skip", /^already triaged/u, { ENABLED: "true", ALREADY_TRIAGED: "true" }],
  ]) {
    const outputs = {};
    await applyWorkTriage({
      context,
      core: { setOutput: (name, value) => (outputs[name] = value) },
      env: { ISSUE_NUMBER: "7", SUMMARY_PAYLOAD, ...env },
    });
    const report = readJson(SUMMARY_PAYLOAD);
    assert.equal(report.status, status);
    assert.match(report.summary, summary);
    assert.equal(outputs["should-comment"], "false");
    assert.equal(outputs["investigation-chain-reason"], "no-investigation-command");
  }
});
