"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const moduleUrl = (name) =>
  pathToFileURL(path.join(__dirname, "../actions/check-trusted-trigger", name))
    .href;

const REPOSITORY = "acme/repo";
const SHA = "a".repeat(40);
const RUN = {
  id: 9001,
  run_attempt: 1,
  repository: { full_name: REPOSITORY },
  head_repository: { full_name: REPOSITORY },
  path: ".github/workflows/ci.yml",
  head_branch: "main",
  head_sha: SHA,
  conclusion: "success",
  event: "push",
};

async function outcomeOf({ jobPages = [], ...options } = {}) {
  const { checkTrustedWorkflowRun } = await import(
    moduleUrl("trusted-workflow-run.mjs")
  );
  const { GitHubError } = await import(moduleUrl("github-client.mjs"));
  const jobPaths = [];
  const github = async (_method, apiPath) => {
    if (apiPath.includes("/jobs?")) {
      jobPaths.push(apiPath.split("?")[1]);
      return jobPages[jobPaths.length - 1] ?? jobPages.at(-1);
    }
    if (apiPath.endsWith("/actions/runs/9001")) return RUN;
    if (apiPath.endsWith("/actions/runs/7"))
      return { id: 7, run_attempt: 1, triggering_actor: { id: 11 } };
    if (apiPath.includes("/git/ref/tags/"))
      throw new GitHubError(404, apiPath, "");
    if (apiPath.includes("/git/ref/heads/"))
      return { ref: "refs/heads/main", object: { sha: SHA } };
    return { status: "identical" };
  };
  const reason = await checkTrustedWorkflowRun({
    github,
    repository: REPOSITORY,
    event: { repository: { default_branch: "main" }, workflow_run: RUN },
    list: { ids: new Set([11]), humans: new Set() },
    deniedIds: new Set(),
    requireKind: "human",
    lanesAppId: null,
    trustedWorkflowRunPath: RUN.path,
    runId: "7",
    runAttempt: "1",
    ...options,
  }).then(
    (result) => result.reason,
    (error) => error.reason,
  );
  return { reason, jobPaths };
}

test("checkTrustedWorkflowRun parses its token lists and refuses invalid ones", async () => {
  const cases = [
    [{ trustedWorkflowRunPath: `a.yml ${RUN.path}` }, "untrusted-actor"],
    [{ trustedWorkflowRunPath: ".github/workflows/a..yml" }, "untrusted-actor"],
    [{ trustedWorkflowRunPath: " , " }, "untrusted-actor"],
    [{ trustedWorkflowRunPath: null }, "untrusted-actor"],
    [
      { trustedWorkflowRunPath: `.github/workflows/b.yaml,\n${RUN.path}` },
      "ok",
    ],
    [{ trustedWorkflowRunConclusions: null }, "ok"],
    [{ trustedWorkflowRunConclusions: "" }, "untrusted-actor"],
    [{ trustedWorkflowRunConclusions: "success nope" }, "untrusted-actor"],
    [{ trustedWorkflowRunConclusions: "failure, success" }, "ok"],
    [{ trustedWorkflowRunEvents: null }, "ok"],
    [{ trustedWorkflowRunEvents: "push Bad" }, "untrusted-actor"],
    [{ trustedWorkflowRunEvents: "schedule" }, "untrusted-actor"],
    [{ trustedWorkflowRunEvents: "schedule push" }, "ok"],
  ];
  const outcomes = await Promise.all(
    cases.map(async ([options]) => (await outcomeOf(options)).reason),
  );
  assert.deepEqual(
    outcomes,
    cases.map(([, expected]) => expected),
  );
});

test("checkTrustedWorkflowRun admits a listed rerunner and refuses denied or stranger ones", async () => {
  const outcomes = await Promise.all(
    [
      { deniedIds: new Set([11]) },
      { list: { ids: new Set(), humans: new Set() } },
      { lanesAppId: 11, deniedIds: new Set([11]) },
      { requireKind: "" },
    ].map(async (options) => (await outcomeOf(options)).reason),
  );
  assert.deepEqual(outcomes, [
    "untrusted-rerunner",
    "untrusted-rerunner",
    "untrusted-rerunner",
    "ok",
  ]);
});

test("checkTrustedWorkflowRun pages jobs by total_count and refuses a partial list", async () => {
  const job = { name: "gate", status: "completed", conclusion: "success" };
  const gate = { trustedWorkflowRunJob: "gate" };
  const paged = await outcomeOf({
    ...gate,
    jobPages: [
      { total_count: 2, jobs: [{ ...job, conclusion: "skipped" }] },
      { total_count: 2, jobs: [job] },
    ],
  });
  assert.equal(paged.reason, "ok");
  assert.deepEqual(paged.jobPaths, ["per_page=100", "per_page=100&page=2"]);

  const uncounted = await outcomeOf({ ...gate, jobPages: [{ jobs: [job] }] });
  assert.equal(uncounted.reason, "ok");
  assert.equal(uncounted.jobPaths.length, 1);

  const stalled = await outcomeOf({
    ...gate,
    jobPages: [
      { total_count: 3, jobs: [job] },
      { total_count: 3, jobs: [] },
    ],
  });
  assert.equal(stalled.reason, "upstream-job-skipped");
  assert.equal(stalled.jobPaths.length, 2);

  const endless = await outcomeOf({
    ...gate,
    jobPages: [{ total_count: 999, jobs: [job] }],
  });
  assert.equal(endless.reason, "upstream-job-skipped");
  assert.equal(endless.jobPaths.length, 50);
});
