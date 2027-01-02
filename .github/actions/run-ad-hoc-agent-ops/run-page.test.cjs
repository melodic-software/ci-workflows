"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const PULL_REQUEST = "[#7](https://github.com/acme/demo/pull/7)";
const REPORT_URL = "https://github.com/acme/demo/actions/runs/42/artifacts/9";
const REPORT_LINK = `[Download the report](${REPORT_URL})`;
const PASSED = { command: "npm test", result: "passed", detail: "" };
const FINDING = { severity: "low", title: "Slow loop", detail: "It reads each file twice." };
const REPORT = {
  status: "changes-proposed",
  summary: "The parser refuses duplicate keys.",
  changes: ["A duplicate key is an error."],
  findings: [],
  files_changed: ["src/parser.ts"],
  checks: [PASSED],
  remaining_work: [],
  harness_problems: [],
};
const NO_CHANGE = { ...REPORT, changes: [], files_changed: [] };
const PROBLEM = "[environment] registry.example: the sandbox refused the host";

async function showRun({
  mode = "draft-pr",
  report = REPORT,
  hasPatch = true,
  isPushed = hasPatch,
  isPullRequestRefused = false,
  env = {},
  problems = [],
  environmentProblems = JSON.stringify([problems, []]),
}) {
  const { runPublish } = await import("./publish.mjs");
  const { readAssignments } = require("../../scripts/actions-expression.cjs");
  const root = makeTemporaryDirectory("ad-hoc-page-");
  const file = (name) => path.join(root, name);
  if (report) fs.writeFileSync(file("structured.json"), JSON.stringify(report));
  if (hasPatch) fs.writeFileSync(file("a.patch"), "diff --git a/src/parser.ts b/src/parser.ts\n");
  const shared = {
    STANDARDS_DIR: process.env.STANDARDS_DIR,
    CAPABILITY: "custom",
    MODE: mode,
    GITHUB_REPOSITORY: "acme/demo",
    GITHUB_RUN_ID: "42",
  };
  const publishing = runPublish({
    env: {
      ...shared,
      AD_HOC_OPERATION: isPushed ? "publish" : "evaluate",
      AGENT_OUTCOME: "success",
      PUSHED: String(isPushed),
      TARGET_BRANCH: "automation/ad-hoc-custom-42",
      STRUCTURED_OUTPUT_PATH: file("structured.json"),
      PATCH_PATH: file("a.patch"),
      REPORT_DIR: file("report"),
      GITHUB_OUTPUT: file("output"),
      GITHUB_STEP_SUMMARY: file("summary-of-publish"),
      ...env,
    },
    openDraftPr: async () => {
      if (!isPullRequestRefused) return { number: "7", url: "https://github.com/acme/demo/pull/7" };
      throw Object.assign(new Error("label refused <!-- a -->"), { pr: { number: "7", url: "" } });
    },
  });
  await (isPullRequestRefused ? assert.rejects(publishing) : publishing);
  assert.equal(fs.existsSync(file("summary-of-publish")), false);
  const published = readAssignments(fs.readFileSync(file("output"), "utf8"));
  return showPage({
    root,
    env: shared,
    results: {
      "run-ad-hoc-agent": {
        result: "success",
        outputs: {
          "patch-artifact": hasPatch ? "a.patch" : "",
          "environment-problems": environmentProblems,
        },
      },
      "push-ad-hoc-draft": { result: "success", outputs: { pushed: String(isPushed) } },
      "publish-ad-hoc-result": {
        result: "success",
        outputs: { ...published, "report-url": REPORT_URL },
      },
    },
  });
}

function showPage({ root = makeTemporaryDirectory("ad-hoc-page-"), env, results }) {
  const summary = path.join(root, "summary");
  const run = spawnSync(process.execPath, [path.join(__dirname, "dispatch.mjs")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      AD_HOC_OPERATION: "report-outcome",
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: path.join(root, "outcome-output"),
      GITHUB_STEP_SUMMARY: summary,
      EVENT_NAME: "workflow_dispatch",
      STORED_REPORT_DIR: path.join(root, "report"),
      RESULTS_JSON: JSON.stringify({
        "verify-trigger": { result: "success", outputs: { proceed: "true" } },
        "resolve-ad-hoc": { result: "success", outputs: { "should-run": "true" } },
        "publish-ad-hoc-result": { result: "skipped", outputs: {} },
        ...results,
      }),
      ...env,
    },
  });
  assert.equal(run.stderr, "");
  return { page: fs.readFileSync(summary, "utf8"), log: run.stdout };
}

const firstLine = (page) => page.split("\n", 1)[0];

for (const [name, run, expected] of [
  ["a proven draft", {}, `Draft pull request ${PULL_REQUEST} is open, and every check passed.`],
  [
    "a proven pull request",
    { mode: "pr" },
    `Pull request ${PULL_REQUEST} is open, and every check passed.`,
  ],
  [
    "an unproven draft",
    { report: { ...REPORT, checks: [{ ...PASSED, result: "failed" }] } },
    `Draft pull request ${PULL_REQUEST} is open, but something is left to check or to do.`,
  ],
  [
    "an unfinished draft without a report",
    { report: null, env: { AGENT_OUTCOME: "failure", AGENT_FAILURE_CLASS: "timeout" } },
    `Draft pull request ${PULL_REQUEST} is open, but the agent stopped before it was done.`,
  ],
  [
    "a clean run",
    { report: { ...NO_CHANGE, status: "clean" }, hasPatch: false },
    `The agent found nothing to change. ${REPORT_LINK}.`,
  ],
  [
    "a readonly run with a finding",
    {
      mode: "readonly",
      report: { ...NO_CHANGE, status: "findings-reported", findings: [FINDING] },
      hasPatch: false,
    },
    `The agent reported 1 finding and changed nothing. ${REPORT_LINK}.`,
  ],
  [
    "a readonly run that describes a change",
    { mode: "readonly", hasPatch: false },
    `The agent proposes a change, but mode \`readonly\` opens no pull request. ${REPORT_LINK}.`,
  ],
  [
    "a clean verification with a failed check",
    {
      mode: "verify",
      report: { ...NO_CHANGE, status: "clean", checks: [{ ...PASSED, result: "failed" }] },
      hasPatch: false,
    },
    `The agent found nothing to change, but not every check passed. ${REPORT_LINK}.`,
  ],
  [
    "a clean verification without a check",
    { mode: "verify", report: { ...NO_CHANGE, status: "clean", checks: [] }, hasPatch: false },
    `The agent found nothing to change, but it reported no check. ${REPORT_LINK}.`,
  ],
  [
    "a draft run that only reports findings",
    {
      report: { ...NO_CHANGE, status: "findings-reported", findings: [FINDING, FINDING] },
      hasPatch: false,
    },
    `The agent reported 2 findings and opened no pull request. ${REPORT_LINK}.`,
  ],
  [
    "a skipped task",
    { report: { ...NO_CHANGE, status: "skipped" }, hasPatch: false },
    `The agent skipped the task. ${REPORT_LINK}.`,
  ],
  [
    "a skipped task that left a change",
    { report: { ...NO_CHANGE, status: "skipped" }, isPushed: false },
    `The change of the agent was not published. ${REPORT_LINK}.`,
  ],
  [
    "a pushed change without a pull request",
    { env: { AD_HOC_OPERATION: "evaluate" } },
    `The change is on the branch \`automation/ad-hoc-custom-42\`, but no pull request is open. ${REPORT_LINK}.`,
  ],
  [
    "a change that was not pushed",
    { isPushed: false },
    `The change of the agent was not published. ${REPORT_LINK}.`,
  ],
  [
    "a failed agent",
    { mode: "readonly", report: null, hasPatch: false, env: { AGENT_OUTCOME: "failure" } },
    `The run failed. ${REPORT_LINK}.`,
  ],
  [
    "a change that mode pr does not publish",
    { mode: "pr", report: { ...REPORT, remaining_work: ["Port the tests."] }, isPushed: false },
    `The run failed and opened no pull request. ${REPORT_LINK}.`,
  ],
  [
    "a pull request that could not be finished",
    { isPullRequestRefused: true },
    `The run failed, and pull request ${PULL_REQUEST} may be closed.`,
  ],
]) {
  test(`the page of ${name} starts with its result`, async () => {
    const { page } = await showRun(run);
    assert.equal(firstLine(page), expected);
    assert.match(
      page,
      /\n<details>\n<summary>Full report<\/summary>\n\n# Ad-Hoc[\s\S]*<\/details>\n$/u,
    );
  });
}

test("the page of a run with open points names them, then the environment problems, then the report", async () => {
  const report = {
    ...REPORT,
    checks: [PASSED, { command: "npm run e2e", result: "not-run", detail: "no browser" }],
    remaining_work: ["Port the parser of the tests. @octocat <b>x</b>"],
  };
  const second = "[tool-error/Bash] the shell stopped";
  const { page, log } = await showRun({ report, problems: [PROBLEM, second] });
  const [top, details] = page.split("\n<details>\n");
  assert.equal(
    top.replaceAll("\u{200B}", ""),
    [
      `Draft pull request ${PULL_REQUEST} is open, but something is left to check or to do.`,
      "### Open points",
      "- Left to do: Port the parser of the tests. @octocat &lt;b>x&lt;/b>\n- Checks not run: `npm run e2e`, because no browser",
      "### Environment problems",
      `- ${PROBLEM}\n- ${second}\n`,
    ].join("\n\n"),
  );
  assert.match(details, /^<summary>Full report<\/summary>/u);
  assert.doesNotMatch(page, /@octocat|<b>|Recover the change|## Environment Problems/u);
  const warnings = log.split("\n").filter((line) => line.includes("title=2 environment problems"));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(PROBLEM));
});

test("a problem that only the stored report names is redacted in the log and on the page", async () => {
  const token = ["gh", "p_", "a1B2".repeat(9)].join("");
  const report = { ...REPORT, harness_problems: [`${PROBLEM} ${token}`] };
  const { page, log } = await showRun({ report, environmentProblems: "" });
  for (const text of [page, log]) {
    assert.ok(text.includes("the sandbox refused the host"), text);
    assert.ok(!text.includes(token), text);
  }
});

test("the page of a draft starts with the title of its change", async () => {
  const title = "feat(parser): refuse duplicate keys";
  const { page } = await showRun({
    report: { ...REPORT, pr_title: title },
    env: { VALIDATED_PR_TITLE: title },
  });
  assert.ok(page.startsWith(`**${title}**\n\nDraft pull request ${PULL_REQUEST} is open`), page);
});

test("only a page of a run that pushed nothing offers the stored patch", async () => {
  const lost = await showRun({ isPushed: false });
  assert.match(
    lost.page,
    /<summary>Recover the change of the agent<\/summary>\n\nNothing was pushed/u,
  );
  assert.match(lost.page, /gh run download 42 -R acme\/demo -n a\.patch/u);
  assert.match(
    lost.page,
    /### Open points\n\n- Reason: the branch was not pushed.*\n- Next step: /u,
  );
  for (const run of [{}, { hasPatch: false, report: { ...NO_CHANGE, status: "clean" } }]) {
    assert.doesNotMatch((await showRun(run)).page, /Recover the change/u);
  }
});

test("a page without a reported check says so in its open points", async () => {
  const report = { ...NO_CHANGE, status: "clean", checks: [] };
  const { page } = await showRun({ mode: "verify", report, hasPatch: false });
  assert.match(page, /### Open points\n\n- Checks not run: the agent reported none\./u);
});

test("an error text of GitHub cannot break the page", async () => {
  const { page } = await showRun({ isPullRequestRefused: true });
  assert.match(page, /- Reason: PR creation failed: label refused/u);
  assert.doesNotMatch(page, /<!--/u);
});

test("a refused run and a run without a result say what to do", () => {
  const env = { MODE: "draft-pr", GITHUB_REPOSITORY: "acme/demo", GITHUB_RUN_ID: "42" };
  const reason = "push-not-allowed: x. Fix: y.";
  const preparation = { result: "success", outputs: { "skip-reason": reason } };
  const refused = showPage({ env, results: { "resolve-ad-hoc": preparation } });
  assert.equal(
    refused.page,
    `The agent did not start, because the run was refused.\n\n### Open points\n\n- ${reason}\n`,
  );
  const broken = { result: "failure", outputs: {} };
  const failed = showPage({ env, results: { "publish-ad-hoc-result": broken } });
  assert.equal(
    failed.page,
    "The run failed and opened no pull request.\n\n### Open points\n\n- Next step: Read the log of the job that failed, then start the run again.\n",
  );
});
