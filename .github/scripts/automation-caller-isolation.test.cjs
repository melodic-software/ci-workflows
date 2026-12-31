"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { REPO_ROOT } = require("./github-module-graph.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(REPO_ROOT, ".github", "workflows");
const AUTOMATION_FILE = /^\$\/\.github\/workflows\/(_automation-[\w-]+\.yml)$/u;
const SECRET = /^\$\{\{ secrets\.(\w+) \}\}$/u;
const FALLBACK = "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";
const AUTOMATIONS = "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN";
const TOKEN_OF_WORKFLOW = {
  "$/.github/workflows/triage-work-item.yml": "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN",
};
const LEVELS = ["none", "read", "write"];

const readWorkflow = (name) => parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, name), "utf8"));
const secretNames = (secrets = {}) =>
  Object.values(secrets).map((value) => SECRET.exec(value)?.[1] ?? value);

function highestPermissions(jobs) {
  const highest = {};
  for (const { permissions } of jobs) {
    for (const [scope, level] of Object.entries(permissions ?? {})) {
      if (LEVELS.indexOf(level) > LEVELS.indexOf(highest[scope])) highest[scope] = level;
    }
  }
  return highest;
}

function findJobProblems(jobs) {
  return Object.entries(jobs).flatMap(([id, { permissions, secrets, uses }]) => {
    if (secrets === "inherit") return [`${id} inherits every secret`];
    const allowed = [TOKEN_OF_WORKFLOW[uses] ?? AUTOMATIONS, FALLBACK];
    const foreign = secretNames(secrets).filter((name) => !allowed.includes(name));
    return [
      ...(permissions ? [] : [`${id} states no permissions`]),
      ...foreign.map((name) => `${id} gets ${name}`),
    ];
  });
}

const router = readWorkflow("run-automations.yml");
const automations = Object.entries(router.jobs).flatMap(([id, job]) => {
  const file = AUTOMATION_FILE.exec(job.uses)?.[1];
  return file ? [{ id, job, file, jobs: readWorkflow(file).jobs }] : [];
});

test("the router starts every automation file", () => {
  const files = fs.readdirSync(WORKFLOWS).filter((name) => name.startsWith("_automation-"));
  assert.deepEqual(automations.map(({ file }) => file).sort(), files.sort());
});

test("each job of an automation states its permissions and gets only its own token and the fallback", () => {
  for (const { file, jobs } of automations) {
    assert.deepEqual(findJobProblems(jobs), [], file);
  }
});

test("a missing permissions block, a foreign token and inherited secrets are found", () => {
  const { jobs } = readWorkflow("_automation-issue-triage.yml");
  const problemsAfter = (change) =>
    findJobProblems({ job: { ...jobs["triage-work-item"], ...change } });
  assert.deepEqual(problemsAfter({}), []);
  assert.deepEqual(problemsAfter({ permissions: undefined }), ["job states no permissions"]);
  assert.deepEqual(problemsAfter({ secrets: "inherit" }), ["job inherits every secret"]);
  assert.deepEqual(problemsAfter({ secrets: { TOKEN: `\${{ secrets.${AUTOMATIONS} }}` } }), [
    `job gets ${AUTOMATIONS}`,
  ]);
});

test("the router gives an automation exactly the permissions and secrets that its jobs use", () => {
  for (const { id, job, jobs } of automations) {
    const calledJobs = Object.values(jobs);
    assert.deepEqual(job.permissions, highestPermissions(calledJobs), id);
    assert.deepEqual(
      new Set(secretNames(job.secrets)),
      new Set(calledJobs.flatMap(({ secrets }) => secretNames(secrets))),
      id,
    );
  }
  const { permissions, secrets } = router.jobs["run-work-admission-after-triage"];
  assert.deepEqual(permissions, { contents: "read", "id-token": "write", issues: "write" });
  assert.equal(secrets, undefined);
});

test("the automations for the default branch start only after its own checks", () => {
  const startedAfter = (name, branch) =>
    Object.keys(router.jobs).filter((id) =>
      evaluate(router.jobs[id].if, {
        inputs: { allowlist: " red-main-recovery work-admission work-implement " },
        github: {
          event_name: "workflow_run",
          event: { workflow_run: { name, head_branch: branch } },
        },
      }),
    );
  assert.deepEqual(startedAfter("PR Require Checks", "main"), [
    "run-red-main-recovery",
    "run-work-admission",
    "run-work-implement",
  ]);
  assert.deepEqual(startedAfter("PR Require Checks", "feature"), []);
  assert.deepEqual(startedAfter("PR Require Checks", "gh-readonly-queue/main/pr-1"), []);
  assert.deepEqual(startedAfter("On Pull Request Review", "main"), []);
});

test("a finished pull request run starts neither work admission nor an implementation", () => {
  const admission = readWorkflow("_automation-work-admission.yml").jobs[
    "admit-work-items-reactive"
  ];
  const implementation = readWorkflow("_automation-work-implement.yml").jobs["verify-trigger"];
  const repository = "acme/demo";
  const startedAfter = (change) => {
    const run = {
      name: "PR Require Checks",
      head_branch: "main",
      head_repository: { full_name: repository },
      event: "push",
      conclusion: "success",
      ...change,
    };
    const event = { workflow_run: run, repository: { private: false } };
    const github = { event_name: "workflow_run", repository, event };
    return [admission, implementation].map((job) => evaluate(job.if, { github, vars: {} }));
  };
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    assert.deepEqual(startedAfter({ event }), [true, true], event);
  }
  assert.deepEqual(startedAfter({ event: "pull_request" }), [false, false]);
  assert.deepEqual(startedAfter({ conclusion: "failure" }), [false, false]);
  const fork = { full_name: "outsider/demo" };
  assert.deepEqual(startedAfter({ event: "pull_request", head_repository: fork }), [false, false]);
  assert.equal(startedAfter({ head_repository: fork })[0], false);
});

test("work admission follows triage only when the trigger was accepted", () => {
  const { needs, if: condition } = router.jobs["run-work-admission-after-triage"];
  assert.deepEqual(needs, ["run-issue-triage"]);
  assert.match(condition, /&& needs\.run-issue-triage\.outputs\.proceed == 'true'/u);
  assert.equal(
    readWorkflow("_automation-issue-triage.yml").on.workflow_call.outputs.proceed.value,
    `\${{ jobs.verify-trigger.outputs.proceed }}`,
  );
});

test("the triage job reads untrusted issue text and may only read contents and write issues", () => {
  const triage = readWorkflow("_automation-issue-triage.yml").jobs["triage-work-item"];
  assert.deepEqual(triage.permissions, {
    contents: "read",
    "id-token": "write",
    issues: "write",
  });
});

test("each weekday starts its own gardening capability, and only Monday and Tuesday open pull requests", () => {
  const { with: inputs } = readWorkflow("_automation-gardening-schedule.yml").jobs[
    "run-gardening-schedule"
  ];
  const chosen = (event) => {
    const read = (value) => evaluate(value.slice(3, -2), { github: { event } });
    return [read(inputs.capability), read(inputs.mode)];
  };
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((weekday) => chosen({ schedule: `17 6 * * ${weekday}` })),
    [
      ["simplify-code", "draft-pr"],
      ["tidy-code", "draft-pr"],
      ["perf-hill-climb", "readonly"],
      ["retro-audit", "readonly"],
      ["doc-ablation", "readonly"],
    ],
  );
  assert.deepEqual(chosen({ schedule: "0 0 * * 0" }), ["simplify-code", "readonly"]);
  const byHand = { capability: "scan-architecture", mode: "draft-pr" };
  assert.deepEqual(chosen({ inputs: byHand }), Object.values(byHand));
  assert.match(inputs["options-json"], /"max-open-prs":1\}/u);
});

test("only the run:implement label starts the build of an issue", () => {
  const { jobs } = readWorkflow("_automation-work-implement.yml");
  const conditions = [
    router.jobs["run-work-implement"].if,
    jobs["verify-trigger"].if,
    jobs["implement-work-item"].if,
  ];
  const startedBy = (event) =>
    conditions.map((condition) =>
      evaluate(condition, {
        inputs: { allowlist: " work-implement " },
        github: { event_name: "issues", event },
        needs: { "verify-trigger": { outputs: { proceed: "true" } } },
      }),
    );
  const labeled = (name) => ({ action: "labeled", label: { name } });
  assert.deepEqual(startedBy(labeled("run:implement")), [true, true, true]);
  assert.deepEqual(startedBy(labeled("bug")), [false, false, false]);
  const marked = { action: "field_added", issue_field_value: { option: { name: "agent-ready" } } };
  assert.deepEqual(startedBy(marked), [false, false, false]);

  const caller = readWorkflow("on-automation-event.yml");
  assert.ok(caller.on.issues.types.includes("labeled"));
  assert.match(jobs["implement-work-item"].with["issue-number"], /github\.event\.issue\.number/u);
  const options = JSON.parse(
    evaluate(jobs["verify-trigger"].with["options-json"], {
      github: { event_name: "issues", event: labeled("run:implement") },
    }),
  );
  assert.equal(options["app-label"], "run:implement");
  assert.deepEqual(
    Object.keys(options).filter((name) => name.startsWith("app-field")),
    [],
  );
});

test("a closed issue starts the queue without an issue number, and no other automation", () => {
  const { jobs } = readWorkflow("_automation-work-implement.yml");
  const inputs = { allowlist: ` ${automations.map(({ file }) => file.slice(12, -4)).join(" ")} ` };
  const event = { action: "closed", issue: { number: 7 }, inputs: {} };
  const contexts = {
    inputs,
    github: { event_name: "issues", event },
    needs: {
      "verify-trigger": { outputs: { proceed: "true" } },
      "run-issue-triage": { outputs: {} },
    },
    vars: {},
  };
  const started = Object.keys(router.jobs).filter((id) => evaluate(router.jobs[id].if, contexts));
  assert.deepEqual(started, ["run-work-implement"]);
  const build = jobs["implement-work-item"];
  assert.equal(evaluate(jobs["verify-trigger"].if, contexts), true);
  assert.equal(evaluate(build.if, contexts), true);
  assert.equal(evaluate(build.with["issue-number"], contexts), "");
  assert.equal(evaluateTemplate(build.concurrency.group, contexts), "on-work-implement-allocate");

  const refused = { ...contexts, needs: { "verify-trigger": { outputs: { proceed: "false" } } } };
  assert.equal(evaluate(build.if, refused), false);
});

test("the App that merges may wake the queue by closing an issue, and may not give the order", () => {
  const { jobs } = readWorkflow("_automation-work-implement.yml");
  const allowedBots = (action, login) => {
    const event = { action, sender: { login, id: 42 } };
    const options = evaluate(jobs["verify-trigger"].with["options-json"], {
      github: { event_name: "issues", event },
    });
    return JSON.parse(options)["bot-sender-ids"];
  };
  assert.equal(allowedBots("closed", "melodic-standards-sync[bot]"), "42");
  assert.equal(allowedBots("labeled", "melodic-standards-sync[bot]"), "");
  assert.equal(allowedBots("closed", "another-app[bot]"), "");
});

test("the repair of a pull request knows a start by hand from an automatic one", () => {
  const { jobs } = readWorkflow("_automation-pull-request-unblock.yml");
  const triggerOf = (event_name, workflow_run) =>
    JSON.parse(
      evaluate(jobs["unblock-pull-request"].with["options-json"], {
        github: { event_name, event: { workflow_run } },
        needs: {},
        vars: {},
      }),
    )["trigger-event"];
  assert.equal(triggerOf("workflow_dispatch"), "workflow_dispatch");
  assert.equal(triggerOf("workflow_run", { event: "workflow_dispatch" }), "workflow_run");
  assert.equal(triggerOf("workflow_run", { event: "merge_group" }), "merge_group");
  assert.equal(triggerOf("workflow_run", { event: "pull_request" }), "pull_request");
});
