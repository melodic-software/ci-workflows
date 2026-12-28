"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  CI_WORKFLOWS_REPOSITORY: repository,
  FIRST_PARTY_WORKFLOW_REFS,
} = require("#automation-core/code-hosting");
const { newBreaks } = require("./caller-breaks.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const { branch, tag } = FIRST_PARTY_WORKFLOW_REFS;
const FLOW = ".github/workflows/flow.yml";
const INNER = ".github/workflows/_inner.yml";
const workflowUse = (ref) => `${repository}/${FLOW}@${ref}`;

const reusable = ({ call = {}, job = {}, ...rest } = {}) => ({
  on: { workflow_call: call },
  jobs: { run: { name: "Run", ...job } },
  ...rest,
});

function breaks({ before, after, job = {}, document = {}, rules = [] }) {
  const caller = {
    permissions: {},
    jobs: { call: { name: "Call", uses: workflowUse(branch), ...job } },
    ...document,
  };
  const tree = (files) =>
    new Map(Object.entries(files.on || !files[FLOW] ? { [FLOW]: files } : files));
  return newBreaks({
    before: tree(before),
    after: after === null ? new Map() : tree(after),
    callers: [
      { repository, own: true },
      { repository: "o/app", files: new Map([["a.yml", caller]]), rules },
    ],
    repository,
  }).map((message) => message.replace(/; this would break .*/u, ""));
}

const expectBreak = (change, message) => assert.deepEqual(breaks(change), [`${FLOW}: ${message}`]);

test("a permission the calling job does not grant is a break, also through a nested call", () => {
  const permissions = { issues: "read" };
  const message = "it asks for permission 'issues: read', which the calling job does not grant";
  const before = reusable();
  const after = reusable({ job: { permissions } });
  expectBreak({ before, after }, message);
  assert.deepEqual(breaks({ before, after, job: { permissions } }), []);
  const outer = reusable({ job: { uses: `$/${INNER}` } });
  expectBreak(
    {
      before: { [FLOW]: outer, [INNER]: before },
      after: { [FLOW]: outer, [INNER]: after },
      document: { permissions: { contents: "read" } },
    },
    message,
  );
});

test("a caller that declares no permissions has the read-only default token", () => {
  const change = (permissions) => ({
    before: reusable(),
    after: reusable({ permissions }),
    document: { permissions: undefined },
  });
  assert.deepEqual(breaks(change({ contents: "read" })), []);
  assert.equal(breaks(change({ contents: "write" })).length, 1);
});

test("inputs and secrets a caller passes, or a workflow requires, must match", () => {
  const optional = { type: "string" };
  const required = { type: "string", required: true };
  const inputs = (block) => reusable({ call: { inputs: block } });
  const secrets = (block) => reusable({ call: { secrets: block } });
  const before = inputs({ a: optional });
  expectBreak(
    { before, after: reusable(), job: { with: { A: "x" } } },
    "it does not accept input 'a'",
  );
  assert.deepEqual(breaks({ before, after: reusable() }), []);
  expectBreak({ before, after: inputs({ a: required }) }, "it requires input 'a'");
  expectBreak(
    { before: reusable(), after: secrets({ k: { required: true } }) },
    "it requires secret 'k'",
  );
  const removal = { before: secrets({ k: {} }), after: reusable() };
  expectBreak(
    { ...removal, job: { secrets: { k: `\${{ secrets.K }}` } } },
    "it does not accept secret 'k'",
  );
  assert.deepEqual(breaks({ ...removal, job: { secrets: "inherit" } }), []);
});

test("text from a caller cannot start a workflow command on a new line", () => {
  expectBreak(
    {
      before: reusable({ call: { inputs: { "a\n::error::b": { type: "string" } } } }),
      after: reusable(),
      job: { with: { "a\n::error::b": "x" } },
    },
    "it does not accept input 'a ::error::b'",
  );
});

test("a value must fit the type of its input", () => {
  const typed = (type) => reusable({ call: { inputs: { a: { type } } } });
  const change = { before: typed("string"), after: typed("boolean") };
  const pass = (a) => ({ ...change, job: { with: { a } } });
  expectBreak(pass("true"), "input 'a' must be a boolean");
  assert.deepEqual(breaks(pass(true)), []);
  expectBreak(pass(`\${{ vars.A }}`), "input 'a' is now a boolean");
  const added = { ...pass(`\${{ inputs.a }}`), before: reusable() };
  assert.deepEqual(breaks(added), []);
  const widened = { before: typed("boolean"), after: typed("string") };
  assert.deepEqual(breaks({ ...widened, job: { with: { a: true } } }), []);
});

test("an output that a caller reads must exist", () => {
  const change = {
    before: reusable({ call: { outputs: { sha: { value: "x" } } } }),
    after: reusable(),
  };
  const reads = (value) => ({
    document: {
      jobs: {
        call: { uses: workflowUse(branch) },
        next: { needs: "call", if: value },
      },
    },
  });
  for (const value of [
    "needs.call.outputs.sha",
    "needs['call'].outputs.SHA",
    "needs.call.outputs['sha']",
  ]) {
    expectBreak({ ...change, ...reads(value) }, "it has no output 'sha'");
  }
  assert.deepEqual(breaks({ ...change, ...reads("needs.recall.outputs.sha") }), []);
});

test("only supported shared workflow refs track changes to the called file", () => {
  const change = (uses) => ({ before: reusable(), after: null, job: { uses } });
  for (const ref of [branch, tag]) {
    expectBreak(change(workflowUse(ref)), "the file is gone");
  }
  for (const ref of ["v2", "bad-tag", "feature", "refs/heads/v1", "refs/tags/main"]) {
    assert.deepEqual(breaks(change(workflowUse(ref))), [], ref);
  }
  assert.deepEqual(breaks(change(`other/ci-workflows/${FLOW}@${tag}`)), []);
  const document = { jobs: { job: { steps: [{ uses: workflowUse(tag) }] } } };
  assert.deepEqual(breaks({ before: reusable(), after: null, document }), []);
});

test("a called file must stay, and must stay callable", () => {
  expectBreak({ before: reusable(), after: null }, "the file is gone");
  expectBreak(
    { before: reusable(), after: { on: { push: null }, jobs: {} } },
    "it can no longer be called (no workflow_call trigger)",
  );
});

test("a required check name and a required workflow must stay", () => {
  const before = reusable();
  const after = reusable({ job: { name: "Go" } });
  const rules = [{ context: "Call / Run" }];
  assert.deepEqual(breaks({ before, after, rules }), [
    "required check 'Call / Run' is no longer reported",
  ]);
  assert.deepEqual(breaks({ before, after }), []);
  const all = { pull_request: {}, merge_group: {} };
  for (const event of Object.keys(all)) {
    const { [event]: lost, ...on } = all;
    const change = { before: reusable({ on: all }), after: reusable({ on }) };
    expectBreak(
      { ...change, rules: [{ workflow: FLOW, event }], job: { uses: "./x" } },
      `a ruleset requires it, but it no longer runs on ${event}`,
    );
  }
});

test("a caller that was already broken does not stop an unrelated change", () => {
  const broken = reusable({ job: { permissions: { issues: "read" } } });
  const after = reusable({ ...broken, name: "Other" });
  assert.deepEqual(breaks({ before: broken, after: { ...after, jobs: broken.jobs } }), []);
});

test("steps of a job, a parallel block and a composite action are callers too", () => {
  const action = ".github/actions/greet/action.yml";
  const actionUse = (ref) => `uses: ${repository}/.github/actions/greet@${ref}\n`;
  const use = actionUse(branch);
  const read = `run: echo \${{ steps.g.outputs.text }}`;
  const workflow = (steps) => parseWorkflow(`on: push\njobs:\n  j:\n    steps:\n${steps}`);
  const callers = {
    plain: workflow(`      - id: g\n        ${use}      - ${read}\n`),
    parallel: workflow(`      - parallel:\n          - id: g\n            ${use}      - ${read}\n`),
    composite: parseWorkflow(`runs:\n  steps:\n    - id: g\n      ${use}    - ${read}\n`),
    pinned: workflow(`      - id: g\n        ${actionUse("0123abc")}      - ${read}\n`),
    tagged: workflow(`      - id: g\n        ${actionUse(tag)}      - ${read}\n`),
  };
  const inputs = { style: { required: true, default: "plain" } };
  const [message, ...rest] = newBreaks({
    before: new Map([[action, { outputs: { text: {} } }]]),
    after: new Map([[action, { inputs }]]),
    callers: [{ repository: "o/app", files: new Map(Object.entries(callers)) }],
    repository,
  });
  assert.deepEqual(rest, []);
  assert.equal(
    message,
    `${action}: it has no output 'text'; this would break 3 caller(s) on main: o/app plain, o/app parallel, o/app composite`,
  );
});
