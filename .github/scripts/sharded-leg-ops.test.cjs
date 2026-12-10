"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const {
  dispatchFactoryScript,
} = require("../actions/run-factory-script/dispatch.cjs");
const {
  isHandoffRecord,
  selectPendingShardsPlan,
} = require("./sharded-leg-ops.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

const SHARD_01 = {
  id: "01",
  shard_id: "shard-01",
  artifact: "factory-pr-diff-10-s01-1",
  max_turns: "25",
  code_max_turns: "25",
  sec_max_turns: "20",
};

const SHARD_02 = {
  id: "02",
  shard_id: "shard-02",
  artifact: "factory-pr-diff-10-s02-1",
  max_turns: "25",
  code_max_turns: "25",
  sec_max_turns: "20",
};

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sharded-leg-ops-"));
}

function writeOtelRecord(otelDir, artifactName, records) {
  const dir = path.join(otelDir, artifactName);
  fs.mkdirSync(dir, { recursive: true });
  const lines = records.map((r) => JSON.stringify(r)).join("\n");
  fs.writeFileSync(path.join(dir, "telemetry.jsonl"), `${lines}\n`, "utf8");
}

function writeStructuredOutput(outputsDir, lane, shardId, leg, attempt = 1) {
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.writeFileSync(
    path.join(
      outputsDir,
      `factory-structured-output-${lane}-s${shardId}-${leg}-${attempt}.json`,
    ),
    JSON.stringify({ verdict: "pass" }),
    "utf8",
  );
}

test("api-key cleanly skipped routes all shards to subscription with matching fallback reason", () => {
  const matrix = JSON.stringify({ shard: [SHARD_01, SHARD_02] });

  const disabledPlan = selectPendingShardsPlan({
    lane: "code-review",
    priorLeg: "api-key",
    priorResult: "skipped",
    useApiKey: false,
    hasPrimaryKey: false,
    shardMatrixJson: matrix,
  });
  assert.equal(disabledPlan.run, true);
  assert.deepEqual(
    disabledPlan.pending.map((s) => s.id),
    ["01", "02"],
  );
  assert.equal(disabledPlan.fallbackReason, "api-keys-disabled");

  const missingKeyPlan = selectPendingShardsPlan({
    lane: "code-review",
    priorLeg: "api-key",
    priorResult: "skipped",
    useApiKey: true,
    hasPrimaryKey: false,
    shardMatrixJson: matrix,
  });
  assert.equal(missingKeyPlan.run, true);
  assert.deepEqual(
    missingKeyPlan.pending.map((s) => s.id),
    ["01", "02"],
  );
  assert.equal(missingKeyPlan.fallbackReason, "no-key");

  const unexpectedSkipPlan = selectPendingShardsPlan({
    lane: "code-review",
    priorLeg: "api-key",
    priorResult: "skipped",
    useApiKey: true,
    hasPrimaryKey: true,
    shardMatrixJson: matrix,
  });
  assert.equal(unexpectedSkipPlan.run, false);
  assert.deepEqual(unexpectedSkipPlan.pending, []);
});

test("subscription max-turns on shard 01 + success on shard 02 routes 0 shards to fallback", () => {
  const tmp = makeTmpDir();
  try {
    const outputsDir = path.join(tmp, "outputs");
    const otelDir = path.join(tmp, "otel");

    writeStructuredOutput(outputsDir, "code-review", "02", "subscription", 1);
    writeOtelRecord(otelDir, "factory-otel-code-review-s01-subscription-1", [
      { resourceSpans: [] },
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        stage: "agent-leg",
        legId: "s01-subscription",
        outcome: "failure",
        failureClass: "max-turns",
        handoff: false,
        runAttempt: 1,
      },
    ]);
    writeOtelRecord(otelDir, "factory-otel-code-review-s02-subscription-1", [
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        stage: "agent-leg",
        legId: "s02-subscription",
        outcome: "success",
        handoff: false,
        runAttempt: 1,
      },
    ]);

    const plan = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "failure",
      priorHandoff: "false",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01, SHARD_02] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });

    assert.equal(plan.run, false);
    assert.deepEqual(plan.pending, []);
    assert.equal(plan.fallbackReason, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("subscription rate-limit (handoff=true) on shard 01 + max-turns on shard 02 routes ONLY shard 01 to fallback", () => {
  const tmp = makeTmpDir();
  try {
    const outputsDir = path.join(tmp, "outputs");
    const otelDir = path.join(tmp, "otel");

    writeOtelRecord(otelDir, "factory-otel-code-review-s01-subscription-1", [
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        stage: "agent-leg",
        legId: "s01-subscription",
        outcome: "failure",
        failureClass: "rate-limit",
        handoff: true,
        handoffReason: "limit-stop",
        runAttempt: 1,
      },
    ]);
    writeOtelRecord(otelDir, "factory-otel-code-review-s02-subscription-1", [
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        stage: "agent-leg",
        legId: "s02-subscription",
        outcome: "failure",
        failureClass: "max-turns",
        handoff: false,
        runAttempt: 1,
      },
    ]);

    const plan = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "failure",
      priorHandoff: "false",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01, SHARD_02] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });

    assert.equal(plan.run, true);
    assert.deepEqual(
      plan.pending.map((s) => s.id),
      ["01"],
    );
    assert.deepEqual(
      plan.pendingMatrix.shard.map((s) => s.id),
      ["01"],
    );
    assert.equal(plan.fallbackReason, "limit-stop");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("subscription crash or missing OTel with result=failure fails closed for single and multi-shard runs", () => {
  const tmp = makeTmpDir();
  try {
    const outputsDir = path.join(tmp, "outputs");
    const otelDir = path.join(tmp, "otel");

    const singleFail = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "failure",
      priorHandoff: "",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });
    assert.equal(singleFail.run, false);
    assert.deepEqual(singleFail.pending, []);

    const multiFail = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "failure",
      priorHandoff: "true",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01, SHARD_02] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });
    assert.equal(multiFail.run, false);
    assert.deepEqual(multiFail.pending, []);

    const singleCleanHandoff = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "success",
      priorHandoff: "true",
      priorHandoffReason: "limit-stop",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });
    assert.equal(singleCleanHandoff.run, true);
    assert.deepEqual(
      singleCleanHandoff.pending.map((s) => s.id),
      ["01"],
    );
    assert.equal(singleCleanHandoff.fallbackReason, "limit-stop");

    const singleSuccessNoHandoff = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "success",
      priorHandoff: "false",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });
    assert.equal(singleSuccessNoHandoff.run, false);
    assert.deepEqual(singleSuccessNoHandoff.pending, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("non-handoff failure classes and HTTP 403 auth (handoff=false) never retry while legacy handoff classes work", () => {
  for (const failureClass of [
    "max-turns",
    "other",
    "schema-invalid",
    "timeout",
    "credential-stop",
    "overloaded",
    "install-failed",
    "no-execution",
  ]) {
    assert.equal(
      isHandoffRecord({ outcome: "failure", failureClass, handoff: false }),
      false,
      `${failureClass} with handoff=false must not hand off`,
    );
    assert.equal(
      isHandoffRecord({ outcome: "failure", failureClass }),
      false,
      `${failureClass} without handoff flag must not hand off`,
    );
  }

  assert.equal(
    isHandoffRecord({
      outcome: "failure",
      failureClass: "auth",
      handoff: false,
    }),
    false,
    "HTTP 403 auth with explicit handoff=false must not hand off",
  );
  assert.equal(
    isHandoffRecord({
      outcome: "failure",
      failureClass: "auth",
      handoff: true,
    }),
    true,
  );
  assert.equal(
    isHandoffRecord({ outcome: "failure", failureClass: "credit-stop" }),
    true,
  );
  assert.equal(
    isHandoffRecord({ outcome: "failure", class: "rate-limit" }),
    true,
  );
  assert.equal(isHandoffRecord({ outcome: "success" }), false);
});

test("runAttempt scoping uses the latest attempt <= maxAttempt and ignores superseded or future attempts", () => {
  const tmp = makeTmpDir();
  try {
    const outputsDir = path.join(tmp, "outputs");
    const otelDir = path.join(tmp, "otel");

    writeOtelRecord(otelDir, "factory-otel-code-review-s01-subscription-1", [
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        legId: "s01-subscription",
        outcome: "failure",
        failureClass: "rate-limit",
        handoff: true,
        handoffReason: "limit-stop",
        runAttempt: 1,
      },
    ]);
    writeOtelRecord(otelDir, "factory-otel-code-review-s01-subscription-2", [
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        legId: "s01-subscription",
        outcome: "failure",
        failureClass: "max-turns",
        handoff: false,
        runAttempt: 2,
      },
    ]);
    writeOtelRecord(otelDir, "factory-otel-code-review-s01-subscription-3", [
      {
        schemaVersion: 1,
        kind: "lane-outcome",
        lane: "code-review",
        legId: "s01-subscription",
        outcome: "failure",
        failureClass: "rate-limit",
        handoff: true,
        runAttempt: 3,
      },
    ]);

    const attempt2Plan = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "failure",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01] }),
      outputsDir,
      otelDir,
      runAttempt: "2",
    });
    assert.equal(attempt2Plan.run, false);
    assert.deepEqual(attempt2Plan.pending, []);

    const attempt1Plan = selectPendingShardsPlan({
      lane: "code-review",
      priorLeg: "subscription",
      priorResult: "failure",
      shardMatrixJson: JSON.stringify({ shard: [SHARD_01] }),
      outputsDir,
      otelDir,
      runAttempt: "1",
    });
    assert.equal(attempt1Plan.run, true);
    assert.deepEqual(
      attempt1Plan.pending.map((s) => s.id),
      ["01"],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("end-to-end emit-telemetry -> run-factory-script sharded-leg:select-pending filters max-turns and keeps rate-limit", async () => {
  const { buildTelemetryPayload } = await import(
    pathToFileURL(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "publish-stage-telemetry",
        "stage-payload.mjs",
      ),
    ).href
  );
  const { executeCommandAsync } = await import(
    pathToFileURL(
      path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs"),
    ).href
  );

  const tmp = makeTmpDir();
  try {
    const outputsDir = path.join(tmp, "outputs");
    const otelDir = path.join(tmp, "otel");
    const emitShard = async ({
      legId,
      failureClass,
      handoff,
      handoffReason,
    }) => {
      const artifactDir = path.join(
        otelDir,
        `factory-otel-code-review-${legId}-1`,
      );
      fs.mkdirSync(artifactDir, { recursive: true });
      const otelFile = path.join(artifactDir, "telemetry.jsonl");
      const payloadFile = path.join(tmp, `${legId}-payload.json`);
      const staged = buildTelemetryPayload({
        PIPELINE_NAME: "agent-leg",
        TASK_NAME: "code-review",
        STAGE: "agent-leg",
        LANE: "code-review",
        LEG_ID: legId,
        TASK_RESULT: "failure",
        FAILURE_CLASS: failureClass,
        HANDOFF: handoff,
        HANDOFF_REASON: handoffReason,
        RUN_ID: "48391829977",
        RUN_ATTEMPT: "1",
        JOB_ID: "run-agent-leg",
        OTEL_FILE: otelFile,
      });
      fs.writeFileSync(payloadFile, JSON.stringify(staged), "utf8");
      await executeCommandAsync({
        command: "emit-telemetry",
        workspaceDir: tmp,
        payloadFile,
      });
    };

    await emitShard({
      legId: "s01-subscription",
      failureClass: "rate-limit",
      handoff: "true",
      handoffReason: "limit-stop",
    });
    await emitShard({
      legId: "s02-subscription",
      failureClass: "max-turns",
      handoff: "false",
      handoffReason: "",
    });

    const captured = {};
    const env = {
      LANE: "code-review",
      PRIOR_LEG: "subscription",
      PRIOR_RESULT: "failure",
      PRIOR_HANDOFF: "false",
      SHARD_MATRIX: JSON.stringify({ shard: [SHARD_01, SHARD_02] }),
      OUT_DIR: outputsDir,
      OTEL_DIR: otelDir,
      RUN_ATTEMPT: "1",
    };
    await dispatchFactoryScript("sharded-leg:select-pending", {
      core: {
        setOutput(name, value) {
          captured[name] = value;
        },
      },
      env,
    });
    assert.equal(captured.run, "true");
    assert.deepEqual(
      JSON.parse(captured["pending-matrix"]).shard.map((s) => s.id),
      ["01"],
    );
    assert.equal(captured["fallback-reason"], "limit-stop");

    const ghOut = path.join(tmp, "github-output");
    fs.writeFileSync(ghOut, "", "utf8");
    const cli = spawnSync(
      process.execPath,
      [path.join(__dirname, "sharded-leg-ops.cjs")],
      {
        encoding: "utf8",
        env: { ...process.env, ...env, GITHUB_OUTPUT: ghOut },
      },
    );
    assert.equal(cli.status, 0, cli.stderr);
    const outText = fs.readFileSync(ghOut, "utf8");
    assert.match(outText, /^run=true$/mu);
    assert.match(outText, /^fallback-reason=limit-stop$/mu);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("_sharded-three-leg-stage.yml and _agent-leg.yml enforce per-shard handoff gating without blind failure retries", () => {
  const shardedText = fs.readFileSync(
    path.join(
      REPO_ROOT,
      ".github",
      "workflows",
      "_sharded-three-leg-stage.yml",
    ),
    "utf8",
  );
  const shardedDoc = parseWorkflow(shardedText);

  const subSelect = shardedDoc.jobs["select-subscription-shards"];
  const fbSelect = shardedDoc.jobs["select-fallback-shards"];
  assert.doesNotMatch(
    String(subSelect.if),
    /needs\.run-api-key\.result == 'failure'/u,
  );
  assert.doesNotMatch(
    String(fbSelect.if),
    /needs\.run-subscription\.result == 'failure'/u,
  );

  for (const [jobId, leg] of [
    ["select-subscription-shards", "api-key"],
    ["select-fallback-shards", "subscription"],
  ]) {
    const steps = shardedDoc.jobs[jobId].steps;
    const otelDownload = steps.find(
      (s) =>
        typeof s.uses === "string" &&
        s.uses.startsWith("actions/download-artifact@") &&
        String(s.with?.pattern ?? "").includes(`factory-otel-`),
    );
    assert.ok(
      otelDownload,
      `${jobId} must download factory-otel-${leg} artifacts`,
    );
    assert.equal(
      otelDownload.with?.["merge-multiple"],
      false,
      `${jobId} must keep merge-multiple: false so per-shard telemetry.jsonl files do not overwrite each other`,
    );

    const planStep = steps.find((s) => s.id === "plan");
    assert.equal(planStep?.uses, "$/.github/actions/run-factory-script");
    assert.equal(planStep?.with?.script, "sharded-leg:select-pending");
    assert.equal(planStep?.env?.PRIOR_LEG, leg);
  }

  const agentLegDoc = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "_agent-leg.yml"),
      "utf8",
    ),
  );
  const telemetryStep = agentLegDoc.jobs["run-agent-leg"].steps.find(
    (s) => s.id === "emit-telemetry",
  );
  assert.equal(
    telemetryStep?.with?.handoff,
    `\${{ steps.agent.outputs.handoff }}`,
  );
  assert.equal(
    telemetryStep?.with?.["handoff-reason"],
    `\${{ steps.agent.outputs.handoff-reason }}`,
  );
});
