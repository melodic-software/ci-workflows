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
  const stage = async (issue, pulls) => {
    await stageWorkTriageContext({
      github: {
        rest: { issues: { get: async () => ({ data: issue }) }, pulls },
        graphql: async (query) => ({
          repository: {
            issue: query.includes("comments(")
              ? { comments: { nodes: [{ id: "c", user: { login: "x", type: "User" } }] } }
              : {
                  issueFieldValues: {
                    nodes: [{ name: " Ready ", field: { name: "Work Status" } }],
                  },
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
    workStatus: "Ready",
    repository: "acme/demo",
    openPullRequests: [],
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

  const failing = { list: async () => Promise.reject(new Error("down")) };
  const [withUrl] = await stage({ number: 7, html_url: " https://x/7 " }, failing);
  assert.equal(withUrl.url, "https://x/7");
  assert.match(warnings.join(), /Could not list open pull requests .*\(down\)/u);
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
