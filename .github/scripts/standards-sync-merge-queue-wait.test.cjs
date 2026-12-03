"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const workflowPath = path.join(
  __dirname,
  "..",
  "workflows",
  "maintenance-sync-standards.yml",
);
const workflow = fs.readFileSync(workflowPath, "utf8");
const workflowLines = workflow.split(/\r?\n/u);
const queueStepIndex = workflowLines.findIndex((line) =>
  line.includes("- name: Check whether a sync PR is in the merge queue"),
);

function extractQueueScript() {
  assert.notEqual(queueStepIndex, -1, "merge-queue check step must exist");
  const scriptIndex = workflowLines.findIndex(
    (line, index) => index > queueStepIndex && /^ {10}script: \|$/u.test(line),
  );
  assert.notEqual(scriptIndex, -1, "merge-queue check script block must exist");
  const body = [];
  for (let index = scriptIndex + 1; index < workflowLines.length; index += 1) {
    const line = workflowLines[index];
    if (line.length > 0 && !line.startsWith("            ")) break;
    body.push(line.startsWith("            ") ? line.slice(12) : "");
  }
  return body.join("\n");
}

const queueScript = extractQueueScript();

function stepIndex(name) {
  return workflowLines.findIndex((line) => line.includes(`- name: ${name}`));
}

function extractRunScript(name) {
  const start = stepIndex(name);
  assert.notEqual(start, -1, `step "${name}" must exist`);
  const runIndex = workflowLines.findIndex(
    (line, index) => index > start && /^ {8}run: \|$/u.test(line),
  );
  assert.notEqual(runIndex, -1, `run block for "${name}" must exist`);
  const body = [];
  for (let index = runIndex + 1; index < workflowLines.length; index += 1) {
    const line = workflowLines[index];
    if (line.length > 0 && !line.startsWith("          ")) break;
    body.push(line.startsWith("          ") ? line.slice(10) : "");
  }
  return body.join("\n");
}

test("the merge-queue check runs before the target checkout", () => {
  const checkoutIndex = stepIndex("Check out target");
  assert.notEqual(checkoutIndex, -1);
  assert.ok(queueStepIndex < checkoutIndex);
});

test("the merge-queue check watches the same branch the PR step pushes", () => {
  const queueBranch = /BRANCH: (\S+)/u.exec(
    workflowLines.slice(queueStepIndex, queueStepIndex + 10).join("\n"),
  )?.[1];
  const prBranch = /branch: (\S+)/u.exec(
    workflowLines
      .slice(stepIndex("Open or update reviewed sync PR"))
      .join("\n"),
  )?.[1];
  assert.equal(queueBranch, "chore/standards-sync");
  assert.equal(prBranch, queueBranch);
});

test("the merge-queue check performs no active polling loop and keeps sync timeout at 15 minutes", () => {
  const block = workflowLines
    .slice(queueStepIndex, queueStepIndex + 12)
    .join("\n");
  assert.doesNotMatch(block, /MAX_POLLS|POLL_SECONDS/u);
  assert.doesNotMatch(queueScript, /\bsetTimeout\b/u);
  const syncJob = workflow.slice(workflow.indexOf("\n  sync:\n"));
  const timeoutMinutes = Number(
    /^ {4}timeout-minutes: (\d+)$/mu.exec(syncJob)?.[1],
  );
  assert.equal(timeoutMinutes, 15);
});

test("the merge-queue check uses the target-scoped App token", () => {
  const block = workflowLines
    .slice(queueStepIndex, queueStepIndex + 12)
    .join("\n");
  assert.match(
    block,
    /github-token: \$\{\{ steps\.token\.outputs\.token \}\}/u,
  );
});

test("all target checkout, PR, and arming steps skip when a sync PR is already queued", () => {
  for (const name of [
    "Check out target",
    "Apply managed components",
    "Build reviewed sync PR body",
    "Compute the prepared sync tree",
    "Replace the sync branch when the target refuses its update",
    "Open or update reviewed sync PR",
    "Arm auto-merge on the sync PR",
    "Record non-blocking sync handoff",
  ]) {
    const index = stepIndex(name);
    assert.notEqual(index, -1, `missing step: ${name}`);
    const block = workflowLines.slice(index, index + 6).join("\n");
    assert.match(
      block,
      /if:.*steps\.merge-queue\.outputs\.queued != 'true'/u,
      `step "${name}" must skip when queued`,
    );
  }
});

async function runQueueCheck({ response }) {
  const keys = ["OWNER", "REPO", "BRANCH"];
  const originalValues = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, {
    OWNER: "melodic-software",
    REPO: "claude-code-plugins",
    BRANCH: "chore/standards-sync",
  });
  const queries = [];
  const infos = [];
  const warnings = [];
  const failures = [];
  const outputs = {};
  const summaries = [];
  try {
    const github = {
      graphql: async (query, variables) => {
        queries.push({ query, variables });
        if (response instanceof Error) throw response;
        return { repository: { pullRequests: { nodes: response } } };
      },
    };
    const core = {
      info: (message) => infos.push(message),
      warning: (message) => warnings.push(message),
      setFailed: (message) => failures.push(message),
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      summary: {
        addRaw(text) {
          summaries.push(text);
          return this;
        },
        write: async () => {},
      },
    };
    await new AsyncFunction("github", "core", queueScript)(github, core);
    return { queries, infos, warnings, failures, outputs, summaries };
  } finally {
    for (const key of keys) {
      if (originalValues[key] === undefined) delete process.env[key];
      else process.env[key] = originalValues[key];
    }
  }
}

const sameRepo = { headRepositoryOwner: { login: "melodic-software" } };
const queueEvents = (...types) => ({
  timelineItems: { nodes: types.map((__typename) => ({ __typename })) },
});
const prUrl =
  "https://github.com/melodic-software/claude-code-plugins/pull/6383";
const queued = [
  { number: 6383, url: prUrl, isInMergeQueue: true, ...sameRepo },
];
const open = [{ number: 6383, url: prUrl, isInMergeQueue: false, ...sameRepo }];

test("the query reads url and the latest queue event, which pull-requests read access covers", () => {
  assert.match(queueScript, /\burl\b/u);
  assert.match(
    queueScript,
    /timelineItems\(last: 1, itemTypes: \[ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT\]\)/u,
  );
});

test("a queued PR defers without waiting or failing, emitting PR URL and merge-queue state", async () => {
  const { queries, failures, infos, outputs, summaries } = await runQueueCheck({
    response: queued,
  });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "true");
  assert.equal(outputs["merge-queue-state"], "queued");
  assert.equal(outputs["pr-number"], "6383");
  assert.equal(outputs["pr-url"], prUrl);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0], new RegExp(prUrl, "u"));
  assert.match(summaries[0], /merge queue \(state: queued\)/u);
  assert.ok(infos.some((message) => message.includes(prUrl)));
});

test("a queued PR is detected from its queue event when isInMergeQueue reads false", async () => {
  const enqueued = [
    {
      number: 6383,
      url: prUrl,
      isInMergeQueue: false,
      ...sameRepo,
      ...queueEvents("AddedToMergeQueueEvent"),
    },
  ];
  const { queries, failures, outputs } = await runQueueCheck({
    response: enqueued,
  });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "true");
  assert.equal(outputs["pr-url"], prUrl);
});

test("a PR whose latest queue event is a removal proceeds at once", async () => {
  const dequeued = [
    {
      number: 6383,
      url: prUrl,
      isInMergeQueue: false,
      ...sameRepo,
      ...queueEvents("RemovedFromMergeQueueEvent"),
    },
  ];
  const { queries, outputs } = await runQueueCheck({ response: dequeued });
  assert.equal(queries.length, 1);
  assert.equal(outputs.queued, "false");
  assert.equal(outputs["merge-queue-state"], "clear");
});

test("no open sync PR proceeds after one query", async () => {
  const { queries, failures, outputs } = await runQueueCheck({ response: [] });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "false");
  assert.equal(outputs["merge-queue-state"], "clear");
  assert.equal(queries[0].variables.headRefName, "chore/standards-sync");
  assert.match(queries[0].query, /states: \[OPEN\]/u);
});

test("an open PR outside any merge queue proceeds at once (repos without a queue)", async () => {
  const { queries, failures, outputs } = await runQueueCheck({
    response: open,
  });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "false");
});

test("an unreadable queue state warns and proceeds, as the sync did before", async () => {
  const { queries, failures, warnings, outputs } = await runQueueCheck({
    response: new Error("Something went wrong"),
  });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "false");
  assert.equal(outputs["merge-queue-state"], "unknown");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not read the merge-queue state/u);
});

test("a queued fork PR that reuses the branch name does not defer the sync", async () => {
  const { queries, failures, outputs } = await runQueueCheck({
    response: [
      {
        number: 7000,
        url: "https://github.com/someone-else/claude-code-plugins/pull/7000",
        isInMergeQueue: true,
        headRepositoryOwner: { login: "someone-else" },
      },
    ],
  });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "false");
});

test("the non-blocking sync handoff step emits PR outputs and step summary", () => {
  const handoffScript = extractRunScript("Record non-blocking sync handoff");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-handoff-"));
  const outputPath = path.join(dir, "output");
  const summaryPath = path.join(dir, "summary");
  try {
    for (const [automerge, armed, expectedState] of [
      ["true", "true", "async-auto-merge"],
      ["true", "false", "auto-merge-unarmed"],
      ["true", "", "auto-merge-unarmed"],
      ["false", "", "manual-review"],
    ]) {
      fs.writeFileSync(outputPath, "");
      fs.writeFileSync(summaryPath, "");
      execFileSync("bash", ["-c", handoffScript], {
        env: {
          ...process.env,
          ARMED: armed,
          AUTOMERGE: automerge,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          OPERATION: "created",
          PR_NUMBER: "6383",
          PR_URL: prUrl,
          TARGET: "melodic-software/claude-code-plugins",
        },
      });
      const outputs = Object.fromEntries(
        fs
          .readFileSync(outputPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      assert.deepEqual(outputs, {
        "pr-number": "6383",
        "pr-url": prUrl,
        operation: "created",
        "merge-queue-state": expectedState,
      });
      const summary = fs.readFileSync(summaryPath, "utf8");
      assert.match(summary, new RegExp(prUrl, "u"));
      assert.match(summary, new RegExp(expectedState, "u"));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
