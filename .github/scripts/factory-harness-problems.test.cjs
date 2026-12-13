"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const SLICES = path.join(
  REPO_ROOT,
  "packages",
  "factory-core",
  "src",
  "slices",
);
const REPORTING_LANES = [
  "pr-pipeline/spec-verify",
  "pr-pipeline/code-review",
  "pr-pipeline/security-review",
  "dossier/dossier-explore",
  "dossier/dossier-research",
  "sweep/sweep-simplify",
];

function readYaml(...segments) {
  return parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", ...segments), "utf8"),
  );
}

async function loadCli() {
  return import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
}

test("each unattended read-only and sweep lane offers an optional harness_problems list and says when to use it", () => {
  for (const lane of REPORTING_LANES) {
    const schema = JSON.parse(
      fs.readFileSync(path.join(SLICES, `${lane}.schema.json`), "utf8"),
    );
    assert.deepEqual(
      schema.properties.harness_problems,
      {
        type: "array",
        maxItems: 10,
        items: { type: "string", minLength: 1, maxLength: 300 },
      },
      lane,
    );
    assert.equal(schema.required.includes("harness_problems"), false, lane);
    const prompt = fs.readFileSync(path.join(SLICES, `${lane}.md`), "utf8");
    assert.match(prompt, /list each problem in `harness_problems`/u, lane);
  }
});

test("report-harness-problems counts the listed problems and writes them to the summary as one escaped line each", async () => {
  const { executeCommand } = await loadCli();
  const dir = makeTemporaryDirectory("harness-problems-");
  const payloadFile = path.join(dir, "structured.json");
  fs.writeFileSync(
    payloadFile,
    JSON.stringify({
      verdict: "pass",
      harness_problems: [
        ".factory-context/manifest.json was missing",
        "`npm test`\nexited 0 with <no output>",
        "   ",
        42,
      ],
    }),
  );
  const result = executeCommand({
    command: "report-harness-problems",
    workspaceDir: dir,
    stage: "code-review",
    payloadFile,
  });
  assert.equal(result.outputs["harness-problems"], "2");
  assert.deepEqual(JSON.parse(result.outputs["result-json"]), {
    harnessProblems: [
      ".factory-context/manifest.json was missing",
      "`npm test` exited 0 with <no output>",
    ],
  });
  assert.equal(
    result.summaryMarkdown,
    [
      "### Harness problems reported by `code-review`",
      "",
      "- .factory-context/manifest.json was missing",
      "- \\`npm test\\` exited 0 with &lt;no output&gt;",
      "",
    ].join("\n"),
  );
});

test("report-harness-problems reports zero and writes no summary when the lane listed none", async () => {
  const { executeCommand } = await loadCli();
  for (const payload of [{ verdict: "pass" }, { harness_problems: [] }]) {
    const result = executeCommand({
      command: "report-harness-problems",
      workspaceDir: REPO_ROOT,
      stage: "spec-verify",
      payload,
    });
    assert.equal(result.outputs["harness-problems"], "0");
    assert.equal(result.summaryMarkdown, "");
  }
});

test("report-harness-problems keeps at most ten problems of at most 300 characters", async () => {
  const { executeCommand } = await loadCli();
  const result = executeCommand({
    command: "report-harness-problems",
    workspaceDir: REPO_ROOT,
    stage: "sweep",
    payload: {
      harness_problems: Array.from({ length: 12 }, () => "x".repeat(400)),
    },
  });
  assert.equal(result.outputs["harness-problems"], "10");
  for (const problem of JSON.parse(result.outputs["result-json"])
    .harnessProblems) {
    assert.equal(problem.length, 300);
  }
});

test("_agent-leg.yml reports the structured output's harness problems and passes the count to the summary and telemetry", () => {
  const doc = readYaml("workflows", "_agent-leg.yml");
  const steps = Object.values(doc.jobs).flatMap((job) => job.steps ?? []);
  const report = steps.find((s) => s.id === "harness-problems");
  assert.ok(report, "_agent-leg.yml must run report-harness-problems");
  assert.equal(report.uses, "$/.github/actions/run-factory-core");
  assert.equal(report["continue-on-error"], true);
  assert.equal(report.with.command, "report-harness-problems");
  assert.equal(
    report.with["payload-file"],
    `\${{ steps.agent.outputs.structured-output-file }}`,
  );
  const count = `\${{ steps.harness-problems.outputs.harness-problems }}`;
  const ids = steps.map((s) => s.id);
  const telemetry = steps.find((s) => s.id === "emit-telemetry");
  assert.ok(ids.indexOf("harness-problems") < ids.indexOf("emit-telemetry"));
  assert.equal(telemetry.with["harness-problems"], count);
  const summary = steps.find((s) => s.name === "Write leg step summary");
  assert.equal(summary.env.HARNESS_PROBLEMS, count);
  assert.match(summary.run, /::warning title=Harness problems::/u);

  const action = readYaml("actions", "run-factory-core", "action.yml");
  assert.ok(action.outputs["harness-problems"]);
  const publish = readYaml("actions", "publish-stage-telemetry", "action.yml");
  assert.equal(publish.inputs["harness-problems"].required, false);
});

test("the harness problem count reaches the lane-outcome telemetry event", async () => {
  const { buildTelemetryPayload } = await import(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "publish-stage-telemetry",
      "stage-payload.mjs",
    )
  );
  const { executeCommandAsync } = await loadCli();
  const dir = makeTemporaryDirectory("harness-problems-otel-");
  const otelFile = path.join(dir, "telemetry.jsonl");
  const base = {
    PIPELINE_NAME: "agent-leg",
    STAGE: "agent-leg",
    LANE: "spec-verify",
    TASK_RESULT: "success",
    OTEL_FILE: otelFile,
  };
  assert.equal(
    "harnessProblems" in
      buildTelemetryPayload({ ...base, HARNESS_PROBLEMS: "" }),
    false,
  );
  assert.equal(
    "harnessProblems" in
      buildTelemetryPayload({ ...base, HARNESS_PROBLEMS: "-1" }),
    false,
  );
  const payload = buildTelemetryPayload({ ...base, HARNESS_PROBLEMS: "3" });
  assert.equal(payload.harnessProblems, 3);
  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: dir,
    payload,
  });
  const event = fs
    .readFileSync(otelFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((record) => record.kind === "lane-outcome");
  assert.equal(event.harnessProblems, 3);
});
