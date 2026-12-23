"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflow = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "../workflows/bump-pinned-versions.yml"),
    "utf8",
  ),
);
const { bump, report } = workflow.jobs;
const step = (job, id) =>
  job.steps.find((candidate) => candidate.id === id || candidate.name === id);

function runStep(id, env) {
  const output = path.join(makeTemporaryDirectory("bump-options-"), "output");
  fs.writeFileSync(output, "");
  const result = spawnSync("bash", ["-e", "-c", step(bump, id).run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
  return { ...result, outputs };
}

const readOptions = (options, event = "schedule") =>
  runStep("options", {
    OPTIONS_JSON:
      typeof options === "string" ? options : JSON.stringify(options),
    EVENT_NAME: event,
  });

function reports({ event = "schedule", output = "", cancelled = false }) {
  const expression = /^\$\{\{([\s\S]*)\}\}$/u.exec(report.if)[1];
  return new Function("cancelled", "needs", "github", `return ${expression}`)(
    () => cancelled,
    { bump: { outputs: { report: output } } },
    { event_name: event },
  );
}

test("a caller passes one options input and the App key by name, and grants no more than three scopes", () => {
  const { inputs, secrets } = workflow.on.workflow_call;
  assert.deepEqual(Object.keys(inputs), ["options-json"]);
  assert.deepEqual(Object.keys(secrets), ["MELODIC_PRIVATE_KEY"]);
  assert.equal(secrets.MELODIC_PRIVATE_KEY.required, true);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(bump.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  assert.deepEqual(report.permissions, { issues: "write" });
});

test("the App token reaches only the calling repository and is minted only for prepared bumps", () => {
  const mint = step(bump, "app-token");
  assert.equal(mint.if, `\${{ steps.prepare.outputs.prepared-count > 0 }}`);
  assert.equal(mint.with.repositories, `\${{ github.event.repository.name }}`);
  assert.deepEqual(
    Object.entries(mint.with).filter(([key]) => key.startsWith("permission-")),
    [
      ["permission-contents", "write"],
      ["permission-pull-requests", "write"],
    ],
  );
});

test("a run from any ref but main fails before it checks anything out", () => {
  const guard = "Reject an unreviewed dispatch ref";
  assert.equal(bump.steps[0].name, guard);
  assert.equal(runStep(guard, { DISPATCH_REF: "refs/heads/main" }).status, 0);
  const refused = runStep(guard, { DISPATCH_REF: "refs/heads/topic" });
  assert.equal(refused.status, 1);
  assert.match(
    refused.stdout,
    /^::error::Version bump may run only from refs\/heads\/main; got refs\/heads\/topic\./u,
  );
  assert.equal(step(bump, "Check out").with.ref, "main");
});

test("omitted and null options leave every default to bump-versions", () => {
  const omitted = readOptions({});
  assert.equal(omitted.status, 0, omitted.stderr);
  const { "prepare-options": prepare, ...rest } = omitted.outputs;
  assert.deepEqual(
    new Set(Object.values(JSON.parse(prepare))),
    new Set([null]),
  );
  assert.deepEqual(rest, {
    "issue-labels": "recurring",
    "full-run": "true",
    report: "true",
  });
  assert.deepEqual(
    readOptions({ tools: null, "dry-run": null }).outputs,
    omitted.outputs,
  );
});

test("the options reach bump-versions under its own names", () => {
  const { outputs } = readOptions({
    tools: "jq,uv",
    "dry-run": true,
    osslsigncode: true,
    policy: "tools/policy.yaml",
    "issue-labels": "dependencies, recurring",
  });
  assert.deepEqual(JSON.parse(outputs["prepare-options"]), {
    only: "jq,uv",
    "dry-run": true,
    osslsigncode: true,
    policy: "tools/policy.yaml",
  });
  assert.equal(outputs["issue-labels"], "dependencies, recurring");
});

for (const [name, options, problem] of [
  ["an unknown key", { dry_run: true }, /unknown key "dry_run" \(known: /u],
  ["a wrong type", { "dry-run": "true" }, /dry-run must be a boolean/u],
  ["an array", [], /it is not a JSON object/u],
  ["broken JSON", "{", /it is not valid JSON/u],
  ["no text", "", /it is not valid JSON/u],
]) {
  test(`${name} in options-json stops the run and names the problem and the fix`, () => {
    const { status, stdout, outputs } = readOptions(options);
    assert.equal(status, 1);
    assert.match(
      stdout,
      /^::error::bump-pinned-versions\.yml, input options-json: /u,
    );
    assert.match(stdout, problem);
    assert.match(
      stdout,
      /Fix: correct options-json in the workflow that calls/u,
    );
    assert.deepEqual(outputs, {});
  });
}

test("only a full run can speak for every group, and only a scheduled or full run reports", () => {
  const flags = (options, event) => {
    const { outputs } = readOptions(options, event);
    return [outputs["full-run"], outputs.report];
  };
  const manual = "workflow_dispatch";
  assert.deepEqual(flags({ tools: "", "dry-run": false }, manual), [
    "true",
    "true",
  ]);
  assert.deepEqual(flags({ tools: "jq" }, manual), ["false", "false"]);
  assert.deepEqual(flags({ "dry-run": true }, manual), ["false", "false"]);
  assert.deepEqual(flags({ tools: "jq" }, "schedule"), ["false", "true"]);
  assert.deepEqual(flags({ "report-failure": false }, "schedule"), [
    "true",
    "false",
  ]);
});

test("a scheduled run that died before it read its options is still reported", () => {
  assert.equal(reports({}), true);
  assert.equal(reports({ output: "true" }), true);
  assert.equal(reports({ output: "false" }), false);
  assert.equal(reports({ output: "true", cancelled: true }), false);
  assert.equal(reports({ event: "workflow_dispatch" }), false);
  assert.equal(reports({ event: "workflow_dispatch", output: "true" }), true);
});

test("issues outside the line are touched only after a full run that got through prepare", () => {
  const issues = step(
    report,
    "Open, update or close the issue of each group outside its line",
  );
  assert.match(issues.if, /outputs\.full-run == 'true'/u);
  assert.match(issues.if, /outputs\.outside-line != ''/u);
});
