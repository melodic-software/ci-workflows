"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { isDeepStrictEqual } = require("node:util");
const vm = require("node:vm");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

require("./use-text-rules-fixture.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");
const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const MINT_TOKEN = `\${{ steps.mint.outputs.token || github.token }}`;

const SPLITS = [
  {
    file: "unblock-pull-request.yml",
    publishAction: "publish-unblock-result",
    agent: "unblock-pr",
    push: "push-unblock",
    publish: "publish-unblock",
    pushActivity: "unblock",
    pushIf:
      "(needs.unblock-pr.outputs.patch-rejected-reason != '' || needs.unblock-pr.outputs.has-structured-success == 'true' || (needs.resolve-unblock.outputs.head-ref != '' && needs.unblock-pr.outputs.has-structured-patch == 'true'))",
    pushOutputs: {
      "rejected-reason":
        "steps.push.outputs.rejected-reason || needs.unblock-pr.outputs.patch-rejected-reason",
      "head-sha": "steps.push.outputs.head-sha",
    },
    expectedHead: "needs.resolve-unblock.outputs.head-sha",
    publishReads: { actions: "read" },
    publishScripts: ["unblock:reply-threads", "unblock:stage-publish", "unblock:publish-update"],
  },
  {
    file: "tidy-code.yml",
    agent: "tidy-code",
    push: "push-tidying",
    publish: "publish-tidying",
    pushActivity: "tidy-code",
    pushIf:
      "needs.select-tidy-targets.outputs.can-publish == 'true' && (needs.tidy-code.outputs.patch-artifact != '' || needs.tidy-code.outputs.patch-rejected-reason != '')",
    pushOutputs: {
      branch: "branch",
      "rejected-reason":
        "steps.push.outputs.rejected-reason || needs.tidy-code.outputs.patch-rejected-reason",
    },
    expectedHead: undefined,
    publishScripts: ["tidy:publish-result"],
  },
  {
    file: "simplify-code.yml",
    agent: "simplify-code",
    push: "push-simplification",
    publish: "publish-simplification",
    pushActivity: "simplify-code",
    pushIf:
      "needs.select-simplify-targets.outputs.can-publish == 'true' && (needs.simplify-code.outputs.patch-artifact != '' || needs.simplify-code.outputs.patch-rejected-reason != '')",
    pushOutputs: { branch: "branch" },
    expectedHead:
      "needs.select-simplify-targets.outputs.pr-number != '' && needs.select-simplify-targets.outputs.head-sha || ''",
    publishScripts: ["simplify:publish-result"],
  },
];

const AGENT_WORKFLOWS = [
  "implement-work-item.yml",
  "unblock-pull-request.yml",
  "ad-hoc-agent.yml",
  "review-pull-request.yml",
];

const JOB_PERMISSIONS = {
  "implement-work-item.yml:select-work-slot": { contents: "read", "id-token": "write" },
  "implement-work-item.yml:report-stopped-orders": {},
  "implement-work-item.yml:implement-issue": { contents: "read" },
  "implement-work-item.yml:push-work": { contents: "read", "id-token": "write" },
  "implement-work-item.yml:publish-work": { contents: "read", "id-token": "write" },
  "implement-work-item.yml:return-cancelled-work": { contents: "read", "id-token": "write" },
  "unblock-pull-request.yml:resolve-pr": {
    actions: "read",
    contents: "read",
    "pull-requests": "read",
  },
  "unblock-pull-request.yml:resolve-unblock": {
    actions: "read",
    checks: "read",
    contents: "read",
    "id-token": "write",
    "pull-requests": "read",
  },
  "unblock-pull-request.yml:unblock-pr": { contents: "read" },
  "unblock-pull-request.yml:push-unblock": { contents: "read", "id-token": "write" },
  "unblock-pull-request.yml:publish-unblock": {
    actions: "read",
    contents: "read",
    "id-token": "write",
  },
  "ad-hoc-agent.yml:verify-trigger": { actions: "read", contents: "read", issues: "read" },
  "ad-hoc-agent.yml:resolve-ad-hoc": { contents: "read", issues: "read", "pull-requests": "read" },
  "ad-hoc-agent.yml:stage-context-repos": { contents: "read", "id-token": "write" },
  "ad-hoc-agent.yml:run-ad-hoc-agent": { contents: "read" },
  "ad-hoc-agent.yml:push-ad-hoc-draft": { contents: "read", "id-token": "write" },
  "ad-hoc-agent.yml:publish-ad-hoc-result": {
    actions: "read",
    contents: "read",
    "id-token": "write",
  },
  "ad-hoc-agent.yml:report-outcome": { contents: "read", issues: "write" },
  "review-pull-request.yml:resolve-pr-context": {
    actions: "read",
    checks: "read",
    contents: "read",
    issues: "read",
    "pull-requests": "read",
  },
  "review-pull-request.yml:review-code": { contents: "read" },
  "review-pull-request.yml:review-security": { contents: "read" },
  "review-pull-request.yml:verify-spec": { contents: "read" },
  "review-pull-request.yml:assess-merge-risk": { contents: "read" },
  "review-pull-request.yml:publish-pipeline-verdict": {
    actions: "read",
    contents: "read",
    "id-token": "write",
    issues: "write",
    "pull-requests": "write",
  },
  "review-pull-request.yml:collect-harness-problems": { contents: "read" },
  "review-pull-request.yml:report-harness-problem": {
    actions: "read",
    contents: "read",
    issues: "write",
  },
  "review-pull-request.yml:merge-pull-request": { contents: "read", "id-token": "write" },
  "_partitioned-agent-stage.yml:run-primary": { contents: "read" },
  "_partitioned-agent-stage.yml:select-fallback-partitions": { contents: "read" },
  "_partitioned-agent-stage.yml:run-fallback": { contents: "read" },
  "_unblock-resolve-pr.yml:resolve": { actions: "read", contents: "read", "pull-requests": "read" },
  "verify-trigger.yml:verify-trigger": { actions: "read", contents: "read", issues: "read" },
  "_resolve-pr-context.yml:resolve-pr-context": {
    actions: "read",
    checks: "read",
    contents: "read",
    issues: "read",
    "pull-requests": "read",
  },
  "merge-pull-request.yml:merge-pull-request": { contents: "read", "id-token": "write" },
  "_execute-agent.yml:run-agent": { contents: "read" },
  "_report-ad-hoc-outcome.yml:report-ad-hoc-outcome": { contents: "read" },
  "_report-ad-hoc-outcome.yml:report-unpublished": { contents: "read", issues: "write" },
};

const parsedFiles = new Map();

function loadYaml(file) {
  if (!parsedFiles.has(file)) {
    parsedFiles.set(file, parseWorkflow(fs.readFileSync(file, "utf8")));
  }
  return parsedFiles.get(file);
}

const loadWorkflow = (file) => loadYaml(path.join(WORKFLOWS_DIR, file));
const loadAction = (name) => loadYaml(path.join(ACTIONS_DIR, name, "action.yml"));

const unwrapExpression = (text) => String(text).replace(/^\$\{\{\s*|\s*\}\}$/gu, "");

function expandStepsWithComposites(steps, seen = new Set()) {
  const out = [];
  for (const step of flattenSteps(steps ?? [])) {
    out.push(step);
    const uses = String(step?.uses ?? "");
    if (uses.startsWith("$/" + ".github/actions/")) {
      const actionName = uses.slice(("$/" + ".github/actions/").length);
      if (seen.has(actionName)) continue;
      seen.add(actionName);
      const actionPath = path.join(ACTIONS_DIR, actionName, "action.yml");
      if (fs.existsSync(actionPath)) {
        const doc = loadAction(actionName);
        out.push(...expandStepsWithComposites(doc.runs?.steps ?? [], seen));
      }
    }
  }
  return out;
}

const usesAction = (name) => (step) => step.uses?.includes(`/actions/${name}`);

function readJobPermissions(files) {
  const queue = [...files];
  const permissions = {};
  for (const file of queue) {
    const workflow = loadWorkflow(file);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      permissions[`${file}:${id}`] = job.permissions ?? workflow.permissions ?? null;
      const [, called] = /^\$\/\.github\/workflows\/(.+)$/u.exec(job.uses ?? "") ?? [];
      if (called && !queue.includes(called)) queue.push(called);
    }
  }
  return permissions;
}

function describePermissionProblem(job, actual) {
  const line = `"${job}": ${JSON.stringify(actual[job])},`;
  if (!Object.hasOwn(actual, job)) {
    return `${job}: the job is gone or renamed. Fix: remove or rename its entry in JOB_PERMISSIONS.`;
  }
  if (!Object.hasOwn(JOB_PERMISSIONS, job)) {
    return `${job}: the job has no entry in JOB_PERMISSIONS. Fix: if the job needs each of these permissions, add this line: ${line}`;
  }
  return `${job}: the job has ${JSON.stringify(actual[job])}, but JOB_PERMISSIONS lists ${JSON.stringify(JOB_PERMISSIONS[job])}. Fix: undo the change in the workflow, or, if the job needs each of these permissions, change the entry to: ${line}`;
}

test("the jobs that ask a person to approve can read the approval environment", () => {
  for (const [action, step] of [
    [
      "publish-unblock-result",
      ({ with: inputs }) => inputs?.operation === "unblock:publish-update",
    ],
    ["run-ad-hoc-agent-ops", ({ run }) => run?.includes("dispatch.mjs")],
  ]) {
    const source = fs.readFileSync(path.join(ACTIONS_DIR, action, "action.yml"), "utf8");
    const { env } = parseWorkflow(source).runs.steps.find(step);
    assert.equal(env.READ_TOKEN, `\${{ github.token }}`, action);
  }
});

test("every job of the agent workflows and the workflows they call has exactly the permissions listed for it", () => {
  const actual = readJobPermissions(AGENT_WORKFLOWS);
  const problems = [...new Set([...Object.keys(actual), ...Object.keys(JOB_PERMISSIONS)])]
    .filter((job) => !isDeepStrictEqual(actual[job], JOB_PERMISSIONS[job]))
    .map((job) => describePermissionProblem(job, actual));
  assert.equal(problems.length, 0, problems.join("\n"));
});

for (const split of SPLITS) {
  test(`${split.file} pushes in one job and writes comments and pull requests in the next`, () => {
    const { jobs } = loadWorkflow(split.file);
    const push = jobs[split.push];
    const publishCaller = jobs[split.publish];
    const publishSteps = split.publishAction
      ? loadAction(split.publishAction).runs.steps
      : publishCaller.steps;
    assert.ok(push, split.push);
    assert.ok(publishCaller.needs.includes(split.push));
    const publishActionStep = split.publishAction
      ? publishCaller.steps.find((step) => step.uses === `$/.github/actions/${split.publishAction}`)
      : undefined;
    if (split.publishAction) {
      assert.ok(
        publishActionStep,
        `${split.publish} should invoke $/.github/actions/${split.publishAction}`,
      );
      assert.equal(publishActionStep.with["github-token"], MINT_TOKEN);
    }

    const activity = (steps) => steps.filter(usesAction("request-lane-token")).map((s) => s.with);
    assert.deepEqual(
      activity(push.steps).map((w) => w.activity),
      [split.pushActivity],
    );
    assert.deepEqual(
      activity(publishCaller.steps).map((w) => w.activity),
      ["open-pr"],
    );
    assert.equal(activity(push.steps)[0].lane, activity(publishCaller.steps)[0].lane);
    assert.equal(
      activity(push.steps)[0]["pr-number"],
      activity(publishCaller.steps)[0]["pr-number"],
    );

    assert.equal(push.steps.filter(usesAction("publish-verified-commit")).length, 1);
    assert.ok(!publishSteps.some(usesAction("publish-verified-commit")));

    const expectedScriptToken = split.publishAction ? `\${{ inputs.github-token }}` : MINT_TOKEN;
    const tokenSteps = publishSteps.filter((step) => step.with?.["github-token"]);
    for (const step of tokenSteps) {
      assert.equal(step.with["github-token"], expectedScriptToken, step.name);
    }
    const scripts = tokenSteps.map((step) => step.with.operation).filter(Boolean);
    assert.deepEqual(scripts, split.publishScripts);
    assert.deepEqual(push.permissions, { contents: "read", "id-token": "write" });
    assert.deepEqual(publishCaller.permissions, { ...push.permissions, ...split.publishReads });
  });

  test(`${split.file} reads only outputs the push job declares`, () => {
    const { jobs } = loadWorkflow(split.file);
    const declared = new Set(Object.keys(jobs[split.push].outputs));
    const text = JSON.stringify(jobs[split.publish]);
    const read = [
      ...text.matchAll(new RegExp(`needs\\.${split.push}\\.outputs\\.([a-z-]+)`, "gu")),
    ].map((match) => match[1]);
    assert.ok(read.includes("pushed"));
    for (const name of read) assert.ok(declared.has(name), name);
  });
}

for (const split of SPLITS) {
  const { file, agent, push, publish } = split;
  test(`${file} pushes when there is a patch and publishes either way`, () => {
    const { jobs } = loadWorkflow(file);
    assert.equal(
      String(jobs[push].if).replace(/\s+/gu, " ").trim(),
      `\${{ always() && !cancelled() && ${split.pushIf} }}`,
    );
    assert.match(jobs[publish].if, /^\$\{\{ always\(\) && !cancelled\(\)/u);
    assert.ok(!jobs[publish].if.includes("patch-artifact"));
    assert.ok(!jobs[publish].if.includes(push));
  });

  test(`${file} applies the patch to the revision the agent worked from`, () => {
    const { jobs } = loadWorkflow(file);
    const checkout = jobs[push].steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    const checkoutRefInner = unwrapExpression(checkout.with.ref);
    const agentOpts = String(jobs[agent].with["options-json"] ?? "");
    assert.match(agentOpts, /"checkout-ref":/u);
    assert.ok(
      agentOpts.includes(`toJSON(${checkoutRefInner})`),
      `${file} agent options-json must forward checkout-ref ${checkoutRefInner}`,
    );
    const { with: pushed } = jobs[push].steps.find(({ id }) => id === "push");
    const pushOpts = String(pushed["options-json"] ?? "");
    if (split.expectedHead === undefined) {
      assert.doesNotMatch(pushOpts, /"expected-head-oid":/u);
    } else {
      assert.match(pushOpts, /"expected-head-oid":/u);
      assert.ok(
        pushOpts.includes(`toJSON(${split.expectedHead})`),
        `${file} push options-json must forward expected-head-oid ${split.expectedHead}`,
      );
    }
  });

  test(`${file} reports what its push step did`, () => {
    const { outputs } = loadWorkflow(file).jobs[push];
    assert.equal(outputs.pushed, `\${{ steps.push.outputs.pushed || 'false' }}`);
    assert.equal(
      outputs["skip-status"],
      split.push === "push-unblock" ? undefined : `\${{ steps.mint.outputs.skip-status }}`,
    );
    for (const [name, output] of Object.entries(split.pushOutputs)) {
      const expected = output.includes("steps.")
        ? `\${{ ${output} }}`
        : `\${{ steps.push.outputs.${output} }}`;
      assert.equal(outputs[name], expected);
    }
  });
}

test("unblock hands each push result to the comment under its own name", () => {
  const { jobs } = loadWorkflow("unblock-pull-request.yml");
  const publishCall = jobs["publish-unblock"].steps.find(({ id }) => id === "publish").with[
    "options-json"
  ];
  for (const [optKey, output] of [
    ["mint-outcome", "mint-outcome"],
    ["pushed", "pushed"],
    ["push-rejected-reason", "rejected-reason"],
    ["new-head-sha", "head-sha"],
  ]) {
    assert.ok(
      publishCall.includes(`"${optKey}":`) &&
        publishCall.includes(`needs.push-unblock.outputs.${output}`),
      `${optKey} -> ${output}`,
    );
  }
  const { env } = loadAction("publish-unblock-result").runs.steps.find(
    ({ id }) => id === "stage-publish",
  );
  for (const [name, optKey] of [
    ["MINT_OUTCOME", "mint-outcome"],
    ["PUSHED", "pushed"],
    ["PUSH_REJECTED_REASON", "push-rejected-reason"],
    ["NEW_HEAD_SHA", "new-head-sha"],
  ]) {
    assert.equal(env[name], `\${{ steps.opts.outputs.${optKey} }}`);
  }
  const { outputs } = jobs["push-unblock"];
  assert.equal(outputs["mint-outcome"], `\${{ steps.mint.outcome }}`);
});

test("unblock resolves threads with the shared unblock job token and drops concurrency queue: max", () => {
  const wf = loadWorkflow("unblock-pull-request.yml");
  assert.equal(wf.concurrency?.queue, undefined);
  assert.equal(wf.concurrency?.["cancel-in-progress"], false);
  const { jobs } = wf;
  assert.equal(jobs["close-threads"], undefined);
  const step = jobs["push-unblock"].steps.find(({ id }) => id === "resolve-threads");
  assert.equal(step.with.operation, "unblock:resolve-threads");
  assert.equal(step.with["github-token"], MINT_TOKEN);
  const action = loadAction("run-github-operation");
  for (const name of ["failed-thread-count", "resolved-thread-count", "resolved-threads-json"]) {
    assert.equal(action.outputs[name].value, `\${{ steps.js.outputs.${name} }}`);
  }
});

for (const { file, publishName, marker, env } of [
  {
    file: "automation-tidy-ops.mjs",
    publishName: "publishTidyResult",
    marker: "<!-- automation-tidy-code -->",
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      PUSHED: "true",
      TARGET_BRANCH: "chore/tidy-code",
    },
  },
  {
    file: "automation-simplify-run.mjs",
    publishName: "publishSimplifyResult",
    marker: "<!-- automation-simplify-code -->",
    env: { PR_NUMBER: "7" },
  },
]) {
  test(`${publishName} updates only a comment one of our bots wrote`, async () => {
    const ops = await import(pathToFileURL(path.join(__dirname, file)).href);
    const dir = makeTemporaryDirectory("sticky-author-");
    const sticky = path.join(dir, "sticky.md");
    fs.writeFileSync(sticky, `${marker}\nReport`);
    const publishOver = async (comments) => {
      const writes = [];
      await ops[publishName]({
        github: {
          paginate: async () => comments,
          rest: {
            issues: {
              listComments() {},
              updateComment: async ({ comment_id }) => {
                writes.push(`update ${comment_id}`);
              },
              createComment: async () => {
                writes.push("create");
                return { data: { id: 99 } };
              },
            },
            pulls: { list: async () => ({ data: [{ number: 7 }] }) },
          },
        },
        context: { repo: { owner: "acme", repo: "demo" } },
        core: { info() {}, setOutput() {} },
        env: { STICKY_COMMENT_FILE: sticky, ...env },
      });
      return writes;
    };
    const comment = (id, type, login) => ({ id, body: marker, user: { type, login } });
    const ours = comment(1, "Bot", "melodic-automation-lanes[bot]");
    const person = comment(2, "User", "someone");
    const otherBot = comment(3, "Bot", "other[bot]");
    assert.deepEqual(await publishOver([ours, person, otherBot]), ["update 1"]);
    assert.deepEqual(await publishOver([person, otherBot]), ["create"]);
  });
}

test("every workflow job asks for at most one lane token", () => {
  const mintingJobs = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => /\.ya?ml$/u.test(file))
    .flatMap((file) =>
      Object.entries(loadWorkflow(file).jobs ?? {}).map(([jobId, job]) => ({
        job: `${file}:${jobId}`,
        mints: expandStepsWithComposites(job.steps ?? []).filter(usesAction("request-lane-token"))
          .length,
      })),
    )
    .filter(({ mints }) => mints > 0);
  assert.ok(mintingJobs.length >= SPLITS.length * 2);
  assert.deepEqual(
    mintingJobs.filter(({ mints }) => mints > 1),
    [],
  );
});

function evaluateExpression(expression, contexts) {
  const readContext = (reference) =>
    reference.split(".").reduce((value, key) => value?.[key], contexts) ?? "";
  const script = unwrapExpression(expression).replace(
    /'[^']*'|[a-z][\w-]*(?:\.[\w-]+)+/gu,
    (token) => (token.startsWith("'") ? token : JSON.stringify(readContext(token))),
  );
  return vm.runInNewContext(script);
}

const stepById = (steps, stepId) => steps.find(({ id }) => id === stepId);

function publishRunsAfterPush({ file, push, publish }, pushJob) {
  const { steps } = loadWorkflow(file).jobs[publish];
  return evaluateExpression(stepById(steps, "publish").if, { needs: { [push]: pushJob } });
}

test("tidy and simplify publish only after the push job succeeded or had nothing to push", () => {
  for (const split of SPLITS.slice(1)) {
    for (const [result, runs] of [
      ["success", true],
      ["skipped", true],
      ["failure", false],
      ["cancelled", false],
    ]) {
      assert.equal(publishRunsAfterPush(split, { result }), runs, `${split.file} ${result}`);
    }
  }
});

test("tidy and simplify telemetry carries the result of the push job", async () => {
  const { resolveTelemetryEnv } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "publish-stage-telemetry/stage-payload.mjs")).href
  );
  for (const { file, push, publish } of SPLITS.slice(1)) {
    const options = stepById(loadWorkflow(file).jobs[publish].steps, "emit-telemetry").with[
      "options-json"
    ];
    const position = Number(/"push-result":\{(\d+)\}/u.exec(options)[1]);
    assert.equal(
      options.split(/, toJSON\(/u)[position + 1].replace(/\).*$/u, ""),
      `needs.${push}.result`,
      file,
    );
  }
  const taskResultOf = (taskResult, pushResult) =>
    resolveTelemetryEnv({
      TASK_RESULT: taskResult,
      OPTIONS_JSON: JSON.stringify({ "push-result": pushResult }),
    }).TASK_RESULT;
  for (const [taskResult, pushResult, reported] of [
    ["success", "failure", "failure"],
    ["success", "cancelled", "cancelled"],
    ["success", "success", "success"],
    ["success", "skipped", "success"],
    ["skipped", "skipped", "skipped"],
    ["skipped", "failure", "failure"],
    ["failure", "cancelled", "failure"],
    ["failure", "success", "failure"],
    ["success", undefined, "success"],
  ]) {
    assert.equal(
      taskResultOf(taskResult, pushResult),
      reported,
      `${taskResult} with push ${pushResult}`,
    );
  }
});

test("a rejected tidying patch counts toward the area's failure streak", async () => {
  const split = SPLITS.find(({ file }) => file === "tidy-code.yml");
  const rejectedPush = {
    result: "failure",
    outputs: { pushed: "false", "rejected-reason": "a.txt:1: rule" },
  };
  assert.equal(publishRunsAfterPush(split, rejectedPush), true);

  const { steps } = loadWorkflow(split.file).jobs[split.publish];
  const { publishTidyResult } = await import(
    pathToFileURL(path.join(__dirname, "automation-tidy-ops.mjs")).href
  );
  const watermarksFile = path.join(makeTemporaryDirectory("tidy-rejected-"), "watermarks.json");
  await publishTidyResult({
    github: {
      rest: { actions: { listArtifactsForRepo: async () => ({ data: { artifacts: [] } }) } },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { info() {}, setOutput() {} },
    env: {
      PUSHED: evaluateExpression(stepById(steps, "publish").env.PUSHED, {
        needs: { [split.push]: rejectedPush },
      }),
      HAS_WRITE_TOKEN: "true",
      SELECTED_TARGETS: "src",
      TIDY_OUTCOME: "changes-proposed",
      TIDY_SHOULD_PUBLISH: "true",
      WATERMARKS_FILE: watermarksFile,
    },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(watermarksFile, "utf8")).watermarks, [
    { area: "src", failedStreak: 1 },
  ]);
});

test("publish-investigation publishes GitHub Issue Artifacts with zero branch pushes or pruning", () => {
  const { steps } = loadAction("publish-investigation").runs;
  const usesList = steps.map((step) => step.uses || "");
  const operations = steps.map((step) => step.with?.operation || "");
  assert.ok(
    !usesList.some((uses) => uses.includes("publish-verified-commit")),
    "publish-investigation must not push investigation branches",
  );
  assert.ok(
    !operations.includes("investigation:prune-branch"),
    "publish-investigation must not prune retired investigation branches",
  );

  for (const [id, name, event] of [
    ["publish_explore", "explore.md", "explored"],
    ["publish_research", "research.md", "researched"],
  ]) {
    const step = stepById(steps, id);
    assert.ok(step, `expected ${id} step`);
    assert.equal(step.uses, "$/.github/actions/publish-github-artifact");
    assert.equal(step.with.kind, "issue");
    assert.equal(step.with.name, name);
    assert.equal(step.env.ARTIFACT_TYPE, "generic");
    assert.equal(step.env.ARTIFACT_REQUIRED, "true");
    assert.match(step.if, new RegExp(`,${event},`, "u"));
    assert.match(step.if, /steps\.scan\.outcome == 'success'/u);
    assert.doesNotMatch(step.if, /!cancelled\(\)/u);
  }

  assert.ok(stepById(steps, "scan"), "expected content scan step before artifact publish");
  const stageComment = stepById(steps, "stage-comment");
  assert.equal(stageComment.env.ISSUE_NUMBER, `\${{ inputs.issue-number }}`);
  for (const id of ["stage-comment", "emit"]) {
    assert.doesNotMatch(stepById(steps, id).if, /always\(\)|failure\(\)|cancelled\(\)/u, id);
  }

  const [, taskResult] = /toJSON\((\(steps\.stage\.outcome .*? 'success')\)/u.exec(
    stepById(steps, "emit-telemetry").with["options-json"],
  );
  const okSteps = {
    stage: { outcome: "success" },
    scan: { outcome: "success" },
    publish_explore: { outcome: "success" },
    publish_research: { outcome: "skipped" },
    emit: { outcome: "success", outputs: { "compensation-needed": "false" } },
  };
  assert.equal(
    evaluateExpression(taskResult, {
      steps: { ...okSteps, publish_explore: { outcome: "failure" } },
    }),
    "failure",
  );
  assert.equal(
    evaluateExpression(taskResult, { steps: { ...okSteps, scan: { outcome: "failure" } } }),
    "failure",
  );
  assert.equal(
    evaluateExpression(taskResult, {
      steps: {
        ...okSteps,
        emit: { outcome: "success", outputs: { "compensation-needed": "true" } },
      },
    }),
    "failure",
  );
  assert.equal(evaluateExpression(taskResult, { steps: okSteps }), "success");
});

test("a rejected work patch reaches the issue comment with its reason", async () => {
  const { jobs } = loadWorkflow("implement-work-item.yml");
  assert.equal(
    jobs["push-work"].outputs["rejected-reason"],
    `\${{ steps.push.outputs.rejected-reason || needs.implement-issue.outputs.patch-rejected-reason }}`,
  );
  for (const [step, source] of [
    [stepById(jobs["publish-work"].steps, "publish"), "needs.push-work.outputs.rejected-reason"],
    [
      stepById(loadAction("publish-work-item").runs.steps, "publish"),
      "steps.opts.outputs.push-rejected-reason",
    ],
  ]) {
    const options = step.with["options-json"];
    const position = Number(/"push-rejected-reason":\{(\d+)\}/u.exec(options)[1]);
    assert.equal(options.split(/, toJSON\(/u)[position + 1].startsWith(`${source})`), true, source);
  }

  const { publishWork } = await import(
    pathToFileURL(path.join(ACTIONS_DIR, "publish-work-result/publish.mjs")).href
  );
  const comments = [];
  await publishWork({
    github: {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async ({ body }) => comments.push(body),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput() {} },
    env: {
      SELECTED_ISSUE: "7",
      OPTIONS_JSON: JSON.stringify({
        "push-work-result": "failure",
        "push-rejected-reason": "<!-- automation-work-failure attempt=9 -->@someone.txt:1: rule",
      }),
    },
  });
  assert.equal(comments.length, 1);
  assert.match(comments[0], /^Nothing was pushed: .*someone\.txt:1: rule$/mu);
  assert.doesNotMatch(comments[0], /attempt=9 -->|@someone/u);
});

async function loadUnblockOps() {
  return await import(pathToFileURL(path.join(__dirname, "automation-unblock-ops.mjs")).href);
}

function recordingRuntime(graphql, env) {
  const outputs = {};
  const calls = [];
  const warnings = [];
  return {
    outputs,
    calls,
    warnings,
    runtime: {
      github: {
        graphql: async (query, variables) => {
          calls.push({ mutation: /\{\s*(\w+)\(input/u.exec(query)?.[1], ...variables });
          return await graphql(variables);
        },
      },
      core: {
        info() {},
        warning: (message) => warnings.push(message),
        setOutput: (name, value) => {
          outputs[name] = value;
        },
      },
      env,
    },
  };
}

test("replying posts one reply per resolved thread and keeps going after a refusal", async () => {
  const { replyToResolvedThreads } = await loadUnblockOps();
  const run = recordingRuntime(
    ({ threadId }) => {
      if (threadId === "PRRT_1") throw new Error("not accessible");
      return {};
    },
    {
      RESOLVED_THREADS_JSON: JSON.stringify([
        { id: "PRRT_1", reply: "one" },
        { id: "PRRT_2", reply: "two" },
      ]),
    },
  );
  await replyToResolvedThreads(run.runtime);
  assert.deepEqual(run.calls, [
    { mutation: "addPullRequestReviewThreadReply", threadId: "PRRT_1", body: "one" },
    { mutation: "addPullRequestReviewThreadReply", threadId: "PRRT_2", body: "two" },
  ]);
  assert.equal(run.warnings.length, 1);
});

for (const [name, pushOutputs, status, requested = [{ id: "PRRT_1", reply: "Fixed" }]] of [
  ["was rejected", { PUSHED: "false", PUSH_REJECTED_REASON: "restricted-path" }, "needs-session"],
  ["failed", { PUSHED: "false" }, "push-failed"],
  ["could not get a token", { PUSHED: "false", MINT_OUTCOME: "failure" }, "push-failed"],
  ["stopped before it set any output", {}, "push-failed"],
  [
    "had no patch and failed",
    { PATCH_NAME: "", PUSHED: "false", CLOSING_FAILED: "true" },
    "closing-failed",
  ],
  ["failed with a patch", { PUSHED: "false", CLOSING_FAILED: "true" }, "push-failed"],
  [
    "pushed its patch and then failed to close a thread",
    { PUSHED: "true", CLOSING_FAILED: "true" },
    "unblocked",
  ],
  [
    "had no patch and closed a thread",
    { PATCH_NAME: "", PUSHED: "false", RESOLVED_THREAD_COUNT: "1" },
    "unblocked",
  ],
  ["closed no threads", { PATCH_NAME: "", RESOLVED_THREAD_COUNT: "0" }, "no-changes", []],
  ["skipped thread resolution", { PATCH_NAME: "", RESOLVED_THREAD_COUNT: "" }, "no-changes", []],
  [
    "had nothing to push or close and failed",
    { PATCH_NAME: "", PUSHED: "false", CLOSING_FAILED: "true" },
    "no-changes",
    [],
  ],
]) {
  test(`the unblock comment reports a push job that ${name}`, async () => {
    const { stageUnblockPublish } = await loadUnblockOps();
    const dir = makeTemporaryDirectory("unblock-publish-");
    fs.writeFileSync(
      path.join(dir, "out.json"),
      JSON.stringify({
        status: "fixed",
        summary: "Fixed the test",
        verification_passed: pushOutputs.PATCH_NAME === "" ? null : true,
        resolved_threads: requested,
      }),
    );
    const run = recordingRuntime(() => ({}), {
      PR_NUMBER: "42",
      ELIGIBLE: "true",
      ROUND: "1",
      MAX_ROUNDS: "3",
      MARKER: `<!-- round sha=${"a".repeat(40)} attempt=1 -->`,
      OLD_HEAD_SHA: "a".repeat(40),
      ARTIFACT_NAME: "out.json",
      PATCH_NAME: "fix.patch",
      OUTPUT_DIR: dir,
      COMMENT_PAYLOAD: path.join(dir, "comment.json"),
      SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      ...pushOutputs,
    });
    run.runtime.github.rest = { issues: { listComments() {} } };
    run.runtime.github.paginate = async () => [];
    run.runtime.context = { repo: { owner: "acme", repo: "demo" } };
    await stageUnblockPublish(run.runtime);
    const summary = JSON.parse(fs.readFileSync(run.runtime.env.SUMMARY_PAYLOAD, "utf8"));
    const count = pushOutputs.RESOLVED_THREAD_COUNT;
    assert.equal(summary.metrics.resolvedThreads, count ? Number(count) : undefined);
    assert.equal(run.outputs["should-post"], "true");
    assert.equal(run.outputs["unblock-status"], status);
    if (status === "needs-session") {
      assert.equal(run.outputs["escalation-label"], "needs-session");
    }
  });
}

function listStepScopes() {
  const jobs = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith(".yml"))
    .flatMap((file) =>
      Object.entries(loadWorkflow(file).jobs ?? {}).map(([id, job]) => ({
        label: `${file} ${id}`,
        scope: job,
        steps: job.steps ?? [],
      })),
    );
  const actions = fs
    .readdirSync(ACTIONS_DIR)
    .filter((name) => fs.existsSync(path.join(ACTIONS_DIR, name, "action.yml")))
    .map((name) => {
      const scope = loadAction(name);
      return { label: name, scope, steps: scope.runs.steps ?? [] };
    });
  return [...jobs, ...actions];
}

function listOutputReads(action, { label, scope, steps }) {
  const ids = flattenSteps(steps)
    .filter(({ id, uses }) => id && uses === `$/.github/actions/${action}`)
    .map(({ id }) => id);
  const reads = JSON.stringify(scope).matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g);
  return [...reads]
    .filter(([, id]) => ids.includes(id))
    .map(([text, , output]) => ({ label: `${label}: ${text}`, output }));
}

for (const action of ["run-automation-script", "run-github-operation"]) {
  test(`every output read from ${action} is one it declares`, () => {
    const declared = loadAction(action).outputs;
    const reads = listStepScopes().flatMap((scope) => listOutputReads(action, scope));
    assert.ok(reads.length > 0);
    assert.deepEqual(
      reads.filter(({ output }) => !Object.hasOwn(declared, output)).map(({ label }) => label),
      [],
    );
  });
}
