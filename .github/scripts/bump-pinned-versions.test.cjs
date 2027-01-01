"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
const workflow = readYaml("workflows/bump-pinned-versions.yml");
const optionsAction = readYaml("actions/resolve-bump-options/action.yml");
const { bump, report } = workflow.jobs;
const BUMP_ONLY_OPTION_OUTPUTS = new Set(["prepare-options", "permission-workflows"]);
const step = (job, id) =>
  job.steps.find((candidate) => candidate.id === id || candidate.name === id);

function runBash(args, env) {
  const output = path.join(makeTemporaryDirectory("bump-options-"), "output");
  fs.writeFileSync(output, "");
  const result = spawnSync("bash", args, {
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

const runStep = (id, env) => runBash(["-e", "-c", step(bump, id).run], env);

const readOptions = (options, event = "schedule") =>
  runBash([path.join(__dirname, "../actions/resolve-bump-options/run.sh")], {
    OPTIONS_JSON: typeof options === "string" ? options : JSON.stringify(options),
    EVENT_NAME: event,
  });

const decide = (expression, contexts, cancelled = false) =>
  evaluate(expression.replaceAll("cancelled()", String(cancelled)), contexts);

const reports = ({ event = "schedule", output = "", cancelled = false }) =>
  decide(
    report.if,
    { needs: { bump: { outputs: { report: output } } }, github: { event_name: event } },
    cancelled,
  );

const FAILURE_STEP = "Open, update or close the bump failure issue";
const GROUPS_STEP = "Open, update or close the issue of each group outside its line";
const FINISH_STEP = "Publish the bumps and report the run";

test("a caller passes options-json, optional environment, and optional App secrets, and grants no more than four scopes", () => {
  const { inputs, secrets } = workflow.on.workflow_call;
  assert.deepEqual(Object.keys(inputs), ["options-json", "environment"]);
  assert.equal(inputs.environment.default, "");
  assert.deepEqual(bump.environment, { name: `\${{ inputs.environment }}`, deployment: false });
  assert.deepEqual(Object.keys(secrets), [
    "MELODIC_PRIVATE_KEY",
    "PLUGIN_RELEASE_APP_PRIVATE_KEY",
    "STANDARDS_SYNC_APP_CLIENT_ID",
    "STANDARDS_SYNC_APP_PRIVATE_KEY",
  ]);
  for (const spec of Object.values(secrets)) {
    assert.equal(spec.required, false);
  }
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(bump.permissions, {
    contents: "read",
    "id-token": "write",
    "pull-requests": "read",
  });
  assert.deepEqual(report.permissions, { issues: "write" });
});

test("the App token reaches only the calling repository, resolves per-App credentials, and requests workflows: write only on opt-in", () => {
  const mint = step(bump, "app-token");
  assert.equal(mint.if, `\${{ steps.prepare.outputs.prepared-count > 0 }}`);
  assert.equal(mint.with.repositories, `\${{ github.event.repository.name }}`);
  assert.deepEqual(
    Object.entries(mint.with).filter(([key]) => key.startsWith("permission-")),
    [
      ["permission-contents", "write"],
      ["permission-pull-requests", "write"],
      ["permission-workflows", `\${{ steps.options.outputs.permission-workflows }}`],
    ],
  );

  const resolveToken = (secrets, vars = {}) => {
    const ctx = {
      vars: { PLUGIN_RELEASE_APP_CLIENT_ID: "", ...vars },
      secrets: {
        MELODIC_PRIVATE_KEY: "",
        PLUGIN_RELEASE_APP_PRIVATE_KEY: "",
        STANDARDS_SYNC_APP_CLIENT_ID: "",
        STANDARDS_SYNC_APP_PRIVATE_KEY: "",
        ...secrets,
      },
    };
    return {
      clientId: evaluate(mint.with["client-id"], ctx),
      privateKey: evaluate(mint.with["private-key"], ctx),
    };
  };

  assert.deepEqual(
    resolveToken(
      { MELODIC_PRIVATE_KEY: "melodic-key" },
      { PLUGIN_RELEASE_APP_CLIENT_ID: "unrelated-release-id" },
    ),
    { clientId: "Iv23liB36cN0ipXYShXh", privateKey: "" },
    "the melodic-ai App signs in without a key, also while a caller still passes one",
  );
  assert.deepEqual(resolveToken({}), { clientId: "Iv23liB36cN0ipXYShXh", privateKey: "" });
  assert.deepEqual(
    resolveToken(
      { PLUGIN_RELEASE_APP_PRIVATE_KEY: "release-key" },
      { PLUGIN_RELEASE_APP_CLIENT_ID: "release-client-id" },
    ),
    { clientId: "release-client-id", privateKey: "release-key" },
  );
  assert.deepEqual(resolveToken({ PLUGIN_RELEASE_APP_PRIVATE_KEY: "release-key" }), {
    clientId: "",
    privateKey: "release-key",
  });
  assert.deepEqual(
    resolveToken({
      STANDARDS_SYNC_APP_CLIENT_ID: "sync-client-id",
      STANDARDS_SYNC_APP_PRIVATE_KEY: "sync-key",
    }),
    { clientId: "sync-client-id", privateKey: "sync-key" },
  );
  assert.deepEqual(resolveToken({ STANDARDS_SYNC_APP_PRIVATE_KEY: "sync-key" }), {
    clientId: "",
    privateKey: "sync-key",
  });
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
  assert.equal(step(bump, "Check out").with["persist-credentials"], false);
});

test("omitted and null options leave every default to bump-versions", () => {
  const omitted = readOptions({});
  assert.equal(omitted.status, 0, omitted.stderr);
  const { "prepare-options": prepare, ...rest } = omitted.outputs;
  assert.deepEqual(new Set(Object.values(JSON.parse(prepare))), new Set([null]));
  assert.deepEqual(rest, {
    "permission-workflows": "",
    "issue-labels": "recurring",
    "output-mode": "digest",
    "full-run": "true",
    report: "true",
  });
  assert.deepEqual(
    readOptions({ tools: null, "dry-run": null, "output-mode": null, "permission-workflows": null })
      .outputs,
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
    "output-mode": "issue",
    "permission-workflows": true,
  });
  assert.deepEqual(JSON.parse(outputs["prepare-options"]), {
    only: "jq,uv",
    "dry-run": true,
    osslsigncode: true,
    policy: "tools/policy.yaml",
  });
  assert.equal(outputs["permission-workflows"], "write");
  assert.equal(outputs["issue-labels"], "dependencies, recurring");
  assert.equal(outputs["output-mode"], "issue");
  assert.equal(
    step(bump, "prepare").with["options-json"],
    `\${{ steps.options.outputs.prepare-options }}`,
  );
});

test("both kinds of issue get the same labels, also when the option is empty or was never read", () => {
  assert.equal(readOptions({ "issue-labels": "" }).outputs["issue-labels"], "recurring");
  const labels = (name, value) =>
    evaluate(step(report, name).with.labels, {
      needs: { bump: { outputs: { "issue-labels": value } } },
    });
  assert.equal(labels(FAILURE_STEP, "a, b"), "a, b");
  assert.equal(labels(GROUPS_STEP, "a, b"), "a, b");
  assert.equal(labels(FAILURE_STEP, ""), "recurring");
});

test("the bump job hands on what its own steps wrote", () => {
  const written = Object.keys(readOptions({}).outputs);
  assert.equal(step(bump, "options").with["options-json"], `\${{ inputs.options-json }}`);
  assert.deepEqual(
    Object.entries(optionsAction.outputs).map(([name, { value }]) => [name, value]),
    written.map((name) => [name, `\${{ steps.resolve.outputs.${name} }}`]),
  );
  const from = (id, name) => [name, `\${{ steps.${id}.outputs.${name} }}`];
  assert.deepEqual(
    bump.outputs,
    Object.fromEntries([
      ...written
        .filter((name) => !BUMP_ONLY_OPTION_OUTPUTS.has(name))
        .map((name) => from("options", name)),
      from("prepare", "outside-line"),
      from("prepare", "unfinished-groups"),
    ]),
  );
});

test("finish runs after every prepare that started, and publishes with the App token", () => {
  const finish = step(bump, FINISH_STEP);
  const runs = (outcome, cancelled) =>
    decide(finish.if, { steps: { prepare: { outcome } } }, cancelled);
  assert.equal(runs("success"), true);
  assert.equal(runs("failure"), true);
  assert.equal(runs("skipped"), false);
  assert.equal(runs("success", true), false);
  assert.match(finish.if, /cancelled\(\)/u);
  assert.equal(finish.with.token, `\${{ steps.app-token.outputs.token }}`);
  assert.deepEqual(
    JSON.parse(
      evaluate(finish.with["options-json"], {
        steps: { "app-token": { outputs: { "app-slug": "melodic-ai" } } },
      }),
    ),
    { "app-slug": "melodic-ai" },
  );
});

for (const [name, options, problem] of [
  ["an unknown key", { dry_run: true }, /unknown key "dry_run" \(known: /u],
  ["a key with a percent sign", { "50%0A": true }, /unknown key "50%250A" \(known: /u],
  ["a wrong type", { "dry-run": "true" }, /dry-run must be a boolean/u],
  [
    "a wrong permission-workflows type",
    { "permission-workflows": "write" },
    /permission-workflows must be a boolean/u,
  ],
  ["a wrong output-mode type", { "output-mode": true }, /output-mode must be a string/u],
  [
    "an unknown output-mode value",
    { "output-mode": "email" },
    /output-mode must be "digest" or "issue" \(got "email"\)/u,
  ],
  [
    "an empty output-mode value",
    { "output-mode": "" },
    /output-mode must be "digest" or "issue" \(got ""\)/u,
  ],
  ["an array", [], /it is not a JSON object/u],
  ["broken JSON", "{", /it is not valid JSON/u],
  ["no text", "", /it is not valid JSON/u],
]) {
  test(`${name} in options-json stops the run and names the problem and the fix`, () => {
    const { status, stdout, outputs } = readOptions(options);
    assert.equal(status, 1);
    assert.match(stdout, /^::error::bump-pinned-versions\.yml, input options-json: /u);
    assert.match(stdout, problem);
    assert.match(stdout, /Fix: correct options-json in the workflow that calls/u);
    assert.deepEqual(outputs, {});
  });
}

test("only a full run can speak for every group, and only a scheduled or full run reports", () => {
  const flags = (options, event) => {
    const { outputs } = readOptions(options, event);
    return [outputs["full-run"], outputs.report];
  };
  const manual = "workflow_dispatch";
  assert.deepEqual(flags({ tools: "", "dry-run": false }, manual), ["true", "true"]);
  assert.deepEqual(flags({ tools: "jq" }, manual), ["false", "false"]);
  assert.deepEqual(flags({ "dry-run": true }, manual), ["false", "false"]);
  assert.deepEqual(flags({ tools: "jq" }, "schedule"), ["false", "true"]);
  assert.deepEqual(flags({ "report-failure": false }, "schedule"), ["true", "false"]);
});

test("a scheduled run that died before it read its options is still reported", () => {
  assert.equal(reports({}), true);
  assert.equal(reports({ output: "true" }), true);
  assert.equal(reports({ output: "false" }), false);
  assert.equal(reports({ output: "true", cancelled: true }), false);
  assert.equal(reports({ event: "workflow_dispatch" }), false);
  assert.equal(reports({ event: "workflow_dispatch", output: "true" }), true);
});

test("the failure issue closes only when the bump job succeeded", () => {
  const failed = (result) =>
    evaluate(step(report, FAILURE_STEP).with.failed, { needs: { bump: { result } } });
  assert.equal(failed("success"), false);
  assert.equal(failed("failure"), true);
  assert.equal(failed("cancelled"), true);
});

test("issues outside the line are touched only after a full run that got through prepare", () => {
  const groups = step(report, GROUPS_STEP);
  const touches = (full, outside, cancelled) =>
    decide(
      groups.if,
      { needs: { bump: { outputs: { "full-run": full, "outside-line": outside } } } },
      cancelled,
    );
  assert.equal(touches("true", "[]"), true);
  assert.equal(touches("false", "[]"), false);
  assert.equal(touches("true", ""), false);
  assert.equal(touches("true", "[]", true), false);
  assert.match(groups.if, /cancelled\(\)/u);
  for (const name of ["outside-line", "unfinished-groups", "output-mode"])
    assert.equal(groups.with[name], `\${{ needs.bump.outputs.${name} }}`);
});

test("no process of the engine step can request an OIDC token or change the environment of a later step", () => {
  const engineStep = readYaml("actions/bump-versions/action.yml").runs.steps.find(
    (candidate) => candidate.id === "run",
  );
  const folder = makeTemporaryDirectory("bump-engine-");
  const findHolders = [
    "pid=$$",
    "while ((pid > 1)); do",
    '  if grep -qa withheld-marker "/proc/$pid/environ"; then echo "holder=$pid" >>"$GITHUB_OUTPUT"; fi',
    '  if ((pid == TOP)); then echo "reached=top" >>"$GITHUB_OUTPUT"; exit 0; fi',
    `  pid="$(awk '{ print $4 }' "/proc/$pid/stat")"`,
    "done",
  ].join("\n");
  fs.writeFileSync(path.join(folder, "run.sh"), findHolders);
  const holders = (command) => {
    fs.writeFileSync(path.join(folder, "step.sh"), command);
    return runBash(["-e", path.join(folder, "step.sh")], {
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "withheld-marker",
      ACTIONS_ID_TOKEN_REQUEST_URL: "withheld-marker",
      GITHUB_ENV: "withheld-marker",
      GITHUB_PATH: "withheld-marker",
      GITHUB_ACTION_PATH: folder,
      TOP: String(process.pid),
    }).outputs;
  };
  assert.deepEqual(holders(engineStep.run), { reached: "top" });
  assert.notEqual(holders('bash "$GITHUB_ACTION_PATH/run.sh"').holder, undefined);
});

test("output-mode applies only to report-outside-line while broken-run failure alerts always remain issues", () => {
  const failureStep = step(report, FAILURE_STEP);
  const groupsStep = step(report, GROUPS_STEP);
  assert.equal(failureStep.uses, "$/.github/actions/report-failure-issue");
  assert.equal(Object.hasOwn(failureStep.with ?? {}, "output-mode"), false);
  assert.equal(groupsStep.uses, "$/.github/actions/report-outside-line");
  assert.equal(groupsStep.with["output-mode"], `\${{ needs.bump.outputs.output-mode }}`);
  assert.equal(readOptions({ "output-mode": "digest" }).outputs.report, "true");
  assert.equal(readOptions({ "output-mode": "issue" }).outputs["output-mode"], "issue");
});
