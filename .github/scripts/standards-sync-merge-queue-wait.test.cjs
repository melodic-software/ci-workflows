"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const workflowPath = path.join(__dirname, "..", "workflows", "sync-standards.yml");
const workflow = fs.readFileSync(workflowPath, "utf8");
const workflowLines = workflow.split(/\r?\n/u);
const queueStepIndex = workflowLines.findIndex((line) =>
  line.includes("- name: Check whether a sync PR is in the merge queue"),
);
const queueActionDir = path.join(__dirname, "..", "actions", "check-sync-merge-queue");
const queueScript = fs.readFileSync(path.join(queueActionDir, "check-queue.cjs"), "utf8");
const { checkSyncMergeQueue } = require(path.join(queueActionDir, "check-queue.cjs"));

const handoffScriptPath = path.join(__dirname, "..", "actions", "record-sync-handoff", "record.ts");

function stepIndex(name) {
  return workflowLines.findIndex((line) => line.includes(`- name: ${name}`));
}

test("the merge-queue check runs before the engine install and the target checkout", () => {
  const syncJob = workflow.slice(workflow.indexOf("\n  sync:\n"));
  const queueAt = syncJob.indexOf("- name: Check whether a sync PR is in");
  const installAt = syncJob.indexOf("- name: Install engine dependencies");
  assert.ok(queueAt !== -1 && queueAt < installAt);
  assert.match(
    syncJob.slice(installAt).split("\n")[1],
    /if: steps\.engine\.outputs\.node == 'true' && steps\.merge-queue\.outputs\.queued != 'true'$/u,
  );
  const checkoutIndex = stepIndex("Check out target");
  assert.notEqual(checkoutIndex, -1);
  assert.ok(queueStepIndex < checkoutIndex);
});

test("the merge-queue check watches the same branch the PR step pushes", () => {
  const queueBranch = /branch: (\S+)/u.exec(
    workflowLines.slice(queueStepIndex, queueStepIndex + 10).join("\n"),
  )?.[1];
  const prOptions = /options-json: '([^']+)'/u.exec(
    workflowLines.slice(stepIndex("Open or update reviewed sync PR")).join("\n"),
  )?.[1];
  assert.ok(prOptions, "publish-sync-pr step must pass options-json");
  const prBranch = JSON.parse(prOptions).branch;
  assert.equal(queueBranch, "chore/standards-sync");
  assert.equal(prBranch, queueBranch);
});

test("the merge-queue check performs no active polling loop and keeps sync timeout at 15 minutes", () => {
  const block = workflowLines.slice(queueStepIndex, queueStepIndex + 12).join("\n");
  assert.match(block, /uses: \$\/\.github\/actions\/check-sync-merge-queue/u);
  assert.doesNotMatch(block, /MAX_POLLS|POLL_SECONDS/u);
  assert.doesNotMatch(queueScript, /\bsetTimeout\b/u);
  const syncJob = workflow.slice(workflow.indexOf("\n  sync:\n"));
  const timeoutMinutes = Number(/^ {4}timeout-minutes: (\d+)$/mu.exec(syncJob)?.[1]);
  assert.equal(timeoutMinutes, 15);
});

test("the merge-queue check uses the target-scoped App token", () => {
  const block = workflowLines.slice(queueStepIndex, queueStepIndex + 12).join("\n");
  assert.match(block, /token: \$\{\{ steps\.token\.outputs\.token \}\}/u);
});

test("all target checkout, PR, and arming steps skip when a sync PR is already queued", () => {
  for (const name of [
    "Check out target",
    "Apply managed components",
    "Build reviewed sync PR body",
    "Compute the prepared sync tree",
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

async function runQueueCheck({ response, hasNextPage = false }) {
  const queries = [];
  const infos = [];
  const warnings = [];
  const failures = [];
  const outputs = {};
  const summaries = [];
  const github = {
    graphql: async (query, variables) => {
      queries.push({ query, variables });
      if (response instanceof Error) throw response;
      return { repository: { pullRequests: { nodes: response, pageInfo: { hasNextPage } } } };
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
  await checkSyncMergeQueue({
    github,
    core,
    env: {
      OWNER: "melodic-software",
      REPO: "claude-code-plugins",
      BRANCH: "chore/standards-sync",
    },
  });
  return { queries, infos, warnings, failures, outputs, summaries };
}

const sameRepo = { headRepositoryOwner: { login: "melodic-software" } };
const queueEvents = (...types) => ({
  timelineItems: { nodes: types.map((__typename) => ({ __typename })) },
});
const prUrl = "https://github.com/melodic-software/claude-code-plugins/pull/6383";
const queued = [{ number: 6383, url: prUrl, isInMergeQueue: true, ...sameRepo }];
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
  assert.match(
    summaries[0],
    /next nightly run of Maintenance Sync Standards .* after that pull request has left the queue/u,
  );
  assert.match(
    summaries[0],
    /push there that starts a sync of melodic-software\/claude-code-plugins repeats it sooner/u,
  );
  assert.match(
    summaries[0],
    /syncs nothing while .* public sync pull request failed or was cancelled/u,
  );
  assert.match(summaries[0], /dry-run off and targets melodic-software\/claude-code-plugins\./u);
  assert.doesNotMatch(summaries[0], /private repository|Not a fix for a public one/u);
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
  assert.deepEqual(queries[0].variables.states, ["OPEN"]);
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

const queuedForkPull = {
  number: 7000,
  url: "https://github.com/someone-else/claude-code-plugins/pull/7000",
  isInMergeQueue: true,
  headRepositoryOwner: { login: "someone-else" },
};

test("fork PRs that fill the page make the queue state unknown, not clear", async () => {
  const { warnings, outputs } = await runQueueCheck({
    response: Array(10).fill(queuedForkPull),
    hasNextPage: true,
  });
  assert.equal(outputs.queued, "false");
  assert.equal(outputs["merge-queue-state"], "unknown");
  assert.match(warnings.join("\n"), /10 newest .* come from forks.* Fix: close those/u);
});

test("a queued fork PR that reuses the branch name does not defer the sync", async () => {
  const { queries, failures, outputs } = await runQueueCheck({ response: [queuedForkPull] });
  assert.equal(queries.length, 1);
  assert.equal(failures.length, 0);
  assert.equal(outputs.queued, "false");
});

test("the non-blocking sync handoff step emits PR outputs and step summary", () => {
  const start = stepIndex("Record non-blocking sync handoff");
  assert.notEqual(start, -1);
  assert.match(
    workflowLines.slice(start, start + 6).join("\n"),
    /uses: \$\/\.github\/actions\/record-sync-handoff/u,
  );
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
      execFileSync(process.execPath, [handoffScriptPath], {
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
