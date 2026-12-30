"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  CHECKOUT,
  CI,
  COMMITTED,
  NEW,
  OLD,
  SETUP,
  WORKFLOW,
  advance,
  advanceOfficial,
  assertBlocked,
  commits,
  renderLock,
} = require("./repin-actions-lock-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

function withAdvanceOwnEnv(value, fn) {
  const previous = process.env.RELOCK_ADVANCE_OWN;
  process.env.RELOCK_ADVANCE_OWN = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete process.env.RELOCK_ADVANCE_OWN;
    } else {
      process.env.RELOCK_ADVANCE_OWN = previous;
    }
  }
}

test("RELOCK_ADVANCE_OWN=false skips advancing ci-workflows@main and avoids invoking gh-actions-lock on a no-op run", (t) => {
  const result = withAdvanceOwnEnv("false", () => advance(t));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.after, result.before);
  assert.equal(result.calls, "");
  assert.equal(result.output, "changed=false\n");
});

test("RELOCK_ADVANCE_OWN=false still advances official actions past cooldown without advancing ci-workflows@main", (t) => {
  const result = withAdvanceOwnEnv("false", () => advanceOfficial(t));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: { [WORKFLOW]: [CHECKOUT, CI] },
      dependencies: {
        [CHECKOUT]: { commit: commits["actions/checkout"] },
        [CI]: { commit: OLD },
      },
    }),
  );
  assert.equal(result.output, "changed=true\nofficial-advanced=true\n");
});

test("RELOCK_ADVANCE_OWN=false preserves register_added_workflows while keeping ci-workflows@main pinned", (t) => {
  const added = ".github/workflows/pr-added.yml";
  const result = withAdvanceOwnEnv("false", () =>
    advance(t, {
      files: {
        [added]: [
          "jobs:",
          "  check:",
          "    steps:",
          "      - uses: actions/checkout@v7",
          "      - uses: melodic-software/ci-workflows/.github/actions/bump-versions@main",
          "",
        ].join("\n"),
      },
      managedWorkflows: [WORKFLOW, added],
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "changed=true\n");
  assert.match(result.after, /pr-added\.yml/u);
  assert.ok(result.after.includes(`commit: 'sha1-${OLD}'`));
  assert.ok(!result.after.includes(`commit: 'sha1-${NEW}'`));
});

test("RELOCK_ADVANCE_OWN=false still updates the entry of a synced workflow that changed its actions", (t) => {
  const review = ".github/workflows/on-review.yml";
  const result = withAdvanceOwnEnv("false", () =>
    advance(t, {
      committed: {
        ...COMMITTED,
        workflows: { ...COMMITTED.workflows, [review]: [CI] },
      },
      files: {
        [review]: "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v7\n",
      },
      managedWorkflows: [review],
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      ...COMMITTED,
      workflows: { ...COMMITTED.workflows, [review]: [CHECKOUT] },
    }),
  );
  assert.equal(result.output, "changed=true\n");
});

test("RELOCK_ADVANCE_OWN=false leaves the lock as it was when a synced workflow adds a commit only a fork has", (t) => {
  const review = ".github/workflows/on-review.yml";
  const fork = `actions/checkout@${NEW}`;
  const result = withAdvanceOwnEnv("false", () =>
    advance(t, {
      committed: {
        ...COMMITTED,
        workflows: { ...COMMITTED.workflows, [review]: [CHECKOUT] },
      },
      rewritten: { [fork]: "unreachable-pin" },
      files: { [review]: `jobs:\n  a:\n    steps:\n      - uses: ${fork}\n` },
      managedWorkflows: [review],
    }),
  );
  assertBlocked(result, /could not update the changed workflows in the lock/u);
  assert.equal(result.output, "changed=false\nfailure-classes=untrusted-tag\n");
});

test("RELOCK_ADVANCE_OWN=true advances ci-workflows@main to its new head", (t) => {
  const result = withAdvanceOwnEnv("true", () => advance(t));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      ...COMMITTED,
      dependencies: {
        ...COMMITTED.dependencies,
        [CI]: { commit: NEW, uses: [SETUP] },
      },
    }),
  );
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
});

test("invalid RELOCK_ADVANCE_OWN fails closed with tool-failure", (t) => {
  const result = withAdvanceOwnEnv("bogus", () => advance(t));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RELOCK_ADVANCE_OWN must be true or false/u);
  assert.equal(result.after, result.before);
  assert.equal(result.output, "failure-classes=tool-failure\n");
});

test("repin-actions-lock/action.yml defaults advance-own to false and stays within maxActionInputs", () => {
  const actionPath = path.join(__dirname, "..", "actions", "repin-actions-lock", "action.yml");
  const action = parseWorkflow(fs.readFileSync(actionPath, "utf8"));
  const inputKeys = Object.keys(action.inputs ?? {});
  assert.ok(
    inputKeys.length <= 7,
    `expected <= 7 inputs, got ${inputKeys.length}: ${inputKeys.join(", ")}`,
  );
  assert.equal(action.inputs["advance-own"]?.default, "false");
  assert.equal(action.runs.steps[0].env.RELOCK_ADVANCE_OWN, `${"$"}{{ inputs.advance-own }}`);
});

test("sync-standards.yml gates advance-own on component edits, the scheduled Monday run, or workflow_dispatch input", () => {
  const workflowPath = path.join(__dirname, "..", "workflows", "sync-standards.yml");
  const workflowText = fs.readFileSync(workflowPath, "utf8");
  const workflow = parseWorkflow(workflowText);
  const workflowInputKeys = Object.keys(workflow.on?.workflow_call?.inputs ?? {});
  assert.ok(
    workflowInputKeys.length <= 7,
    `expected <= 7 workflow_call inputs, got ${workflowInputKeys.length}`,
  );
  const syncSteps = workflow.jobs.sync.steps;
  const applyStep = syncSteps.find((s) => s.id === "apply");
  const advanceStep = syncSteps.find((s) => s.id === "advance-lock");
  assert.ok(applyStep, "apply step must exist");
  assert.ok(advanceStep, "advance-lock step must exist");
  assert.equal(applyStep.uses, "$/.github/actions/apply-sync-components");
  const applyScript = path.join(__dirname, "../actions/apply-sync-components/apply.sh");
  assert.equal(advanceStep.with["advance-own"], `${"$"}{{ steps.apply.outputs.advance-own }}`);

  const runApplyDecision = ({ dirty, weekday, eventName, eventPayload }) => {
    const tmp = makeTemporaryDirectory("sync-adv-");
    const fakeBin = path.join(tmp, "bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, "date"), `#!/usr/bin/env bash\necho "${weekday}"\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(
      path.join(fakeBin, "git"),
      `#!/usr/bin/env bash
case "$*" in
  *"write-tree"*) echo "${dirty ? "2222222222222222222222222222222222222222" : "1111111111111111111111111111111111111111"}" ;;
  *"rev-parse"*) echo "1111111111111111111111111111111111111111" ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    const standardsDir = path.join(tmp, ".standards-src", "distribution");
    fs.mkdirSync(standardsDir, { recursive: true });
    fs.writeFileSync(path.join(standardsDir, "sync-manifest.sh"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    });
    const outFile = path.join(tmp, "github-output");
    fs.writeFileSync(outFile, "");
    const eventFile = path.join(tmp, "event.json");
    if (eventPayload !== undefined) {
      fs.writeFileSync(eventFile, JSON.stringify(eventPayload));
    }
    const res = spawnSync("bash", [applyScript], {
      cwd: tmp,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        MANIFEST: "distribution/sync-manifest.yml",
        TARGET: "melodic-software/example",
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: eventName,
        ...(eventPayload === undefined ? {} : { GITHUB_EVENT_PATH: eventFile }),
      },
    });
    assert.equal(res.status, 0, res.stderr);
    const line = fs
      .readFileSync(outFile, "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("advance-own="));
    return line?.split("=")[1];
  };

  assert.equal(runApplyDecision({ dirty: false, weekday: "2", eventName: "schedule" }), "false");
  assert.equal(runApplyDecision({ dirty: false, weekday: "1", eventName: "schedule" }), "true");
  assert.equal(
    runApplyDecision({
      dirty: false,
      weekday: "1",
      eventName: "workflow_dispatch",
      eventPayload: { inputs: { "advance-own": "false" } },
    }),
    "false",
  );
  assert.equal(runApplyDecision({ dirty: true, weekday: "4", eventName: "push" }), "true");
  assert.equal(
    runApplyDecision({
      dirty: false,
      weekday: "3",
      eventName: "workflow_dispatch",
      eventPayload: { inputs: { advance_own: "true" } },
    }),
    "true",
  );
  assert.equal(
    runApplyDecision({
      dirty: false,
      weekday: "3",
      eventName: "workflow_dispatch",
      eventPayload: { inputs: { advance_own: "false" } },
    }),
    "false",
  );
});

test("a sync stops when the list of managed files can't be read", () => {
  const tmp = makeTemporaryDirectory("sync-dest-paths-");
  const distribution = path.join(tmp, ".standards-src", "distribution");
  fs.mkdirSync(distribution, { recursive: true });
  fs.writeFileSync(path.join(distribution, "sync-manifest.sh"), '[[ "$1" != dest-paths ]]\n');
  const result = spawnSync(
    "bash",
    [path.join(__dirname, "../actions/apply-sync-components/apply.sh")],
    {
      cwd: tmp,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: tmp,
        MANIFEST: "distribution/sync-manifest.yml",
        TARGET: "melodic-software/example",
        GITHUB_OUTPUT: path.join(tmp, "github-output"),
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
});
