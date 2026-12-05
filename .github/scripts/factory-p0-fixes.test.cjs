"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function readOutcomeScript() {
  const actionPath = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "report-lane-outcome",
    "action.yml",
  );
  const source = fs.readFileSync(actionPath, "utf8");
  const marker = "        script: |\n";
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "report-lane-outcome must carry a literal script");
  return source
    .slice(start + marker.length)
    .split("\n")
    .map((line) => (line.trim() === "" ? "" : line.slice(10)))
    .join("\n");
}

async function runReportOutcome({
  outcome,
  executionFile,
  credential = "",
  fallbackReason = "",
  laneId = "",
}) {
  const actionDir = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "report-lane-outcome",
  );
  const envPatch = {
    ACTION_PATH: actionDir,
    LANE_OUTCOME: outcome,
    EXECUTION_FILE: executionFile,
    LANE_NAME: "Claude review",
    CREDENTIAL: credential,
    FALLBACK_REASON: fallbackReason,
    LANE_ID: laneId,
  };
  const prev = {};
  for (const [key, value] of Object.entries(envPatch)) {
    prev[key] = process.env[key];
    process.env[key] = value;
  }
  const outputs = {};
  const notices = [];
  const warnings = [];
  const errors = [];
  const failed = [];
  const core = {
    setOutput: (k, v) => {
      outputs[k] = String(v);
    },
    notice: (msg) => notices.push(msg),
    warning: (msg) => warnings.push(msg),
    error: (msg) => errors.push(msg),
    setFailed: (msg) => failed.push(msg),
  };
  try {
    await new AsyncFunction("require", "core", readOutcomeScript())(
      require,
      core,
    );
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return { outputs, notices, warnings, errors, failed };
}

test("_agent-leg.yml passes hide-trace-ids: 'true' to upload-lane-transcript", () => {
  const { doc } = readWorkflow("_agent-leg.yml");
  const job = doc.jobs["run-agent-leg"];
  const transcriptStep = job.steps.find(
    (step) => step.uses === "$/.github/actions/upload-lane-transcript",
  );
  assert.ok(
    transcriptStep,
    "_agent-leg.yml must invoke upload-lane-transcript",
  );
  assert.equal(
    String(transcriptStep.with?.["hide-trace-ids"]),
    "true",
    "_agent-leg.yml must pass hide-trace-ids: 'true' so OTel trace IDs do not false-positive as R2 key pairs",
  );
});

test("factory-dossier.yml guards Write dossier step summary on steps.emit.outcome == 'success'", () => {
  const { doc } = readWorkflow("factory-dossier.yml");
  const summaryStep = doc.jobs["publish-dossier"].steps.find(
    (step) =>
      step.uses === "$/.github/actions/run-factory-core" &&
      step.with?.command === "render-summary",
  );
  assert.ok(summaryStep, "factory-dossier.yml must define render-summary step");
  assert.match(
    String(summaryStep.if ?? ""),
    /steps\.emit\.outcome\s*==\s*'success'/u,
    "Write dossier step summary must guard on steps.emit.outcome == 'success' to avoid ENOENT after upstream failures",
  );
});

test("report-lane-outcome accepts api-keys-disabled fallback-reason and lists it in validation errors", async () => {
  const tmpDir = makeTemporaryDirectory("fallback-reason-");
  const executionFile = path.join(tmpDir, "execution.json");
  fs.writeFileSync(
    executionFile,
    JSON.stringify([
      { type: "result", subtype: "success", is_error: false, num_turns: 3 },
    ]),
  );

  const ok = await runReportOutcome({
    outcome: "success",
    executionFile,
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "api-keys-disabled",
    laneId: "factory-work",
  });
  assert.deepEqual(ok.failed, []);
  assert.equal(ok.outputs.review_failed, "false");
  assert.equal(ok.outputs.review_ran, "true");
  assert.equal(ok.notices.length, 1);
  const record = JSON.parse(ok.outputs.record);
  assert.equal(record.credential.secret, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.deepEqual(record.fallback, { reason: "api-keys-disabled" });
  assert.equal(record.turns, 3);

  const invalid = await runReportOutcome({
    outcome: "success",
    executionFile,
    fallbackReason: "bogus-reason",
  });
  assert.equal(invalid.failed.length, 1);
  assert.match(invalid.failed[0], /api-keys-disabled/u);
});

test("every permission-mode: dontAsk leg across factory workflows defines allowed-tools including Read, Grep, Glob", () => {
  const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
  const factoryFiles = fs
    .readdirSync(workflowsDir)
    .filter((f) => f.startsWith("factory-") && f.endsWith(".yml"))
    .sort();
  assert.ok(factoryFiles.includes("factory-intake.yml"));
  assert.ok(factoryFiles.includes("factory-dossier.yml"));
  assert.ok(factoryFiles.includes("factory-pr-pipeline.yml"));

  let checkedLegs = 0;
  for (const wfFile of factoryFiles) {
    const { doc } = readWorkflow(wfFile);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (job?.uses !== "$/.github/workflows/_agent-leg.yml") continue;
      if (job.with?.["permission-mode"] !== "dontAsk") continue;
      checkedLegs += 1;
      const rawAllowed = String(job.with?.["allowed-tools"] ?? "");
      const allowedList = rawAllowed
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const requiredTool of ["Read", "Grep", "Glob"]) {
        assert.ok(
          allowedList.includes(requiredTool),
          `${wfFile}:${jobId} (permission-mode: dontAsk) must list ${requiredTool} in allowed-tools`,
        );
      }
    }
  }
  assert.ok(
    checkedLegs >= 16,
    `expected at least 16 dontAsk legs across factory workflows, checked ${checkedLegs}`,
  );
});

test("intake-triage, dossier-explore, and dossier-research prompts instruct reading .factory-context/context.json with Read and contain zero em-dashes", () => {
  const promptFiles = [
    "packages/factory-core/src/slices/intake/intake-triage.md",
    "packages/factory-core/src/slices/dossier/dossier-explore.md",
    "packages/factory-core/src/slices/dossier/dossier-research.md",
  ];
  for (const relPath of promptFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(
      content,
      /\.factory-context\/context\.json/u,
      `${relPath} must explicitly name .factory-context/context.json`,
    );
    assert.match(
      content,
      /Read/u,
      `${relPath} must instruct reading context with Read`,
    );
    assert.doesNotMatch(
      content,
      /\u2014/u,
      `${relPath} must not contain em-dashes`,
    );
  }
});
