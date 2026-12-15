"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const MERGE_WORKFLOW = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "factory-pr-pipeline-merge.yml",
);
const MINT_SH = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "request-lane-token",
  "mint.sh",
);

function readMergeWorkflow() {
  const text = fs.readFileSync(MERGE_WORKFLOW, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function parseGithubOutput(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function installFakeCurl(binDir) {
  const fakeCurl = path.join(binDir, "curl");
  fs.writeFileSync(
    fakeCurl,
    `#!/usr/bin/env bash
set -euo pipefail
out_file=""
write_out=""
data=""
url=""
for ((i = 1; i <= $#; i++)); do
  arg="\${!i}"
  case "$arg" in
    @-) cat >/dev/null ;;
    -o)
      i=$((i + 1))
      out_file="\${!i}"
      ;;
    -w)
      i=$((i + 1))
      write_out="\${!i}"
      ;;
    --data-binary)
      i=$((i + 1))
      data="\${!i}"
      ;;
    http://*|https://*)
      url="$arg"
      ;;
  esac
done
if [[ "$url" == *audience=* ]]; then
  printf '{"value":"oidc-jwt-merge-test"}\\n'
  exit 0
fi
if [[ -n "\${FAKE_LOG_BODY:-}" ]]; then
  printf '%s\\n' "$data" >"$FAKE_LOG_BODY"
fi
if [[ "\${FAKE_CURL_EXIT:-0}" != "0" ]]; then
  exit "\${FAKE_CURL_EXIT}"
fi
if [[ -n "$out_file" ]]; then
  printf '%s' "\${FAKE_BROKER_BODY:-}" >"$out_file"
fi
if [[ "$write_out" == '%{http_code}' ]]; then
  printf '%s' "\${FAKE_BROKER_STATUS:-200}"
fi
`,
    { mode: 0o755 },
  );
}

function runMint({
  brokerStatus = "200",
  brokerBody = '{"token":"ghs_merge_tok"}',
  curlExit = "0",
  allowKillSwitchSkip = "false",
}) {
  const tmp = makeTemporaryDirectory("merge-mint-");
  const fakeBin = path.join(tmp, "bin");
  fs.mkdirSync(fakeBin);
  installFakeCurl(fakeBin);
  const outputFile = path.join(tmp, "github-output");
  const summaryFile = path.join(tmp, "github-summary");
  const bodyLog = path.join(tmp, "body.json");
  fs.writeFileSync(outputFile, "");
  fs.writeFileSync(summaryFile, "");

  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    BROKER_URL: "https://broker.example/api/token",
    BROKER_AUDIENCE: "melodic-lanes-token-broker",
    LANE: "factory-pr-pipeline-merge",
    ACTIVITY: "merge",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/id?x=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
    RUNNER_TEMP: tmp,
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    FAKE_LOG_BODY: bodyLog,
    FAKE_BROKER_STATUS: brokerStatus,
    FAKE_BROKER_BODY: brokerBody,
    FAKE_CURL_EXIT: curlExit,
  };
  if (allowKillSwitchSkip !== null) {
    env.ALLOW_KILL_SWITCH_SKIP = allowKillSwitchSkip;
  } else {
    delete env.ALLOW_KILL_SWITCH_SKIP;
  }

  const res = spawnSync("bash", [MINT_SH], { encoding: "utf8", env });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    outputs: parseGithubOutput(outputFile),
    summary: fs.readFileSync(summaryFile, "utf8"),
    requestBody: fs.existsSync(bodyLog)
      ? fs.readFileSync(bodyLog, "utf8").trim()
      : "",
  };
}

test("factory-pr-pipeline-merge.yml skips cleanly with skipped-factory-off when Factory is disabled", () => {
  const { doc } = readMergeWorkflow();
  const job = doc.jobs["reconcile-merge"];
  assert.ok(job, "must define reconcile-merge job");

  const gateStep = job.steps.find((s) => s.id === "factory-gate");
  assert.ok(gateStep?.run, "must define factory-gate step");

  const mintStep = job.steps.find((s) => s.id === "mint");
  const reconcileStep = job.steps.find((s) => s.id === "reconcile");
  const telemetryStep = job.steps.find((s) => s.id === "emit-telemetry");
  assert.ok(mintStep, "must define mint step");
  assert.ok(reconcileStep, "must define reconcile step");
  assert.ok(telemetryStep, "must define emit-telemetry step");

  const offCases = [
    {},
    { FACTORY_LANES_ENABLED: "" },
    { FACTORY_LANES_ENABLED: "false" },
    { FACTORY_LANES_ENABLED: "off" },
    { FACTORY_LANES_ENABLED: "TRUE" },
    { FACTORY_LANES_ENABLED: "true", FACTORY_LANES_REPO_ENABLED: "false" },
    { FACTORY_LANES_ENABLED: "true", FACTORY_LANES_REPO_ENABLED: "off" },
  ];

  for (const vars of offCases) {
    const tmp = makeTemporaryDirectory("merge-gate-off-");
    const outputFile = path.join(tmp, "out");
    const summaryFile = path.join(tmp, "sum");
    fs.writeFileSync(outputFile, "");
    fs.writeFileSync(summaryFile, "");

    const res = spawnSync("bash", ["-c", gateStep.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_LANES_ENABLED: vars.FACTORY_LANES_ENABLED ?? "",
        FACTORY_LANES_REPO_ENABLED: vars.FACTORY_LANES_REPO_ENABLED ?? "",
        PR_NUMBER: "42",
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    assert.equal(
      res.status,
      0,
      `factory-gate must exit 0 for ${JSON.stringify(vars)}`,
    );
    const outputs = parseGithubOutput(outputFile);
    assert.equal(outputs.enabled, "false");
    assert.equal(outputs["skip-status"], "skipped-factory-off");
    assert.equal(outputs["skip-reason"], "factory-lanes-disabled");
    const summary = fs.readFileSync(summaryFile, "utf8");
    assert.match(summary, /skipped-factory-off/u);
    assert.match(summary, /factory-lanes-disabled/u);

    const exprCtx = {
      vars,
      inputs: {
        "broker-url": "https://broker.example/token",
        "broker-audience": "melodic-lanes-token-broker",
      },
      steps: {
        "factory-gate": { outcome: "success", outputs },
        mint: { outcome: "skipped", outputs: {} },
        reconcile: { outcome: "skipped", outputs: {} },
      },
    };
    assert.equal(
      evaluate(mintStep.if, exprCtx),
      false,
      `mint must be skipped for ${JSON.stringify(vars)}`,
    );
    assert.equal(
      evaluate(reconcileStep.if, exprCtx),
      false,
      `reconcile must be skipped for ${JSON.stringify(vars)}`,
    );
    assert.equal(
      evaluate(job.outputs["auto-merge-status"], exprCtx),
      "skipped-factory-off",
    );
    assert.equal(
      evaluate(job.outputs["auto-merge-reason"], exprCtx),
      "factory-lanes-disabled",
    );
    assert.equal(
      evaluate(telemetryStep.with["task-result"], exprCtx),
      "skipped",
    );
  }

  const onCases = [
    { FACTORY_LANES_ENABLED: "true" },
    { FACTORY_LANES_ENABLED: "true", FACTORY_LANES_REPO_ENABLED: "" },
    { FACTORY_LANES_ENABLED: "true", FACTORY_LANES_REPO_ENABLED: "true" },
  ];

  for (const vars of onCases) {
    const tmp = makeTemporaryDirectory("merge-gate-on-");
    const outputFile = path.join(tmp, "out");
    const summaryFile = path.join(tmp, "sum");
    fs.writeFileSync(outputFile, "");
    fs.writeFileSync(summaryFile, "");

    const res = spawnSync("bash", ["-c", gateStep.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_LANES_ENABLED: vars.FACTORY_LANES_ENABLED ?? "",
        FACTORY_LANES_REPO_ENABLED: vars.FACTORY_LANES_REPO_ENABLED ?? "",
        PR_NUMBER: "42",
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    assert.equal(res.status, 0);
    const outputs = parseGithubOutput(outputFile);
    assert.equal(outputs.enabled, "true");
    assert.equal(outputs["skip-status"], undefined);

    const exprCtx = {
      vars,
      inputs: {
        "broker-url": "https://broker.example/token",
        "broker-audience": "melodic-lanes-token-broker",
      },
      steps: {
        "factory-gate": { outcome: "success", outputs },
        mint: { outcome: "success", outputs: { token: "ghs_tok" } },
        reconcile: { outcome: "success", outputs: { status: "armed" } },
      },
    };
    assert.equal(evaluate(mintStep.if, exprCtx), true);
    assert.equal(evaluate(reconcileStep.if, exprCtx), true);
    assert.equal(evaluate(job.outputs["auto-merge-status"], exprCtx), "armed");
    assert.equal(
      evaluate(telemetryStep.with["task-result"], exprCtx),
      "success",
    );
  }
});

test("broker HTTP 403 reason=kill-switch skips cleanly with skipped-kill-switch when opted in", () => {
  const { doc } = readMergeWorkflow();
  const job = doc.jobs["reconcile-merge"];
  const mintStep = job.steps.find((s) => s.id === "mint");
  const reconcileStep = job.steps.find((s) => s.id === "reconcile");
  const telemetryStep = job.steps.find((s) => s.id === "emit-telemetry");

  assert.equal(mintStep?.uses, "$/.github/actions/request-lane-token");
  assert.equal(mintStep?.with?.["allow-kill-switch-skip"], "true");

  const res = runMint({
    brokerStatus: "403",
    brokerBody: '{"reason":"kill-switch"}',
    allowKillSwitchSkip: "true",
  });
  assert.equal(res.status, 0, `expected exit 0, got stderr: ${res.stderr}`);
  assert.equal(res.outputs.token, undefined);
  assert.equal(res.outputs["skip-status"], "skipped-kill-switch");
  assert.equal(res.outputs["skip-reason"], "kill-switch");
  assert.equal(
    res.requestBody,
    '{"lane":"factory-pr-pipeline-merge","activity":"merge"}',
  );
  assert.match(res.stdout, /::add-mask::oidc-jwt-merge-test/u);
  assert.doesNotMatch(res.stdout, /::(?:error|warning|notice)::/u);
  assert.match(res.summary, /HTTP 403, reason: kill-switch/u);

  const exprCtx = {
    vars: { FACTORY_LANES_ENABLED: "true" },
    inputs: {
      "broker-url": "https://broker.example/token",
      "broker-audience": "melodic-lanes-token-broker",
    },
    steps: {
      "factory-gate": { outcome: "success", outputs: { enabled: "true" } },
      mint: { outcome: "success", outputs: res.outputs },
      reconcile: { outcome: "skipped", outputs: {} },
    },
  };
  assert.equal(evaluate(reconcileStep.if, exprCtx), false);
  assert.equal(
    evaluate(job.outputs["auto-merge-status"], exprCtx),
    "skipped-kill-switch",
  );
  assert.equal(
    evaluate(job.outputs["auto-merge-reason"], exprCtx),
    "kill-switch",
  );
  assert.equal(evaluate(telemetryStep.with["task-result"], exprCtx), "skipped");
});

test("broker auth, non-kill-switch 403, 5xx, network errors, and opt-out callers remain strictly fail-closed", () => {
  const failCases = [
    {
      name: "403 kill-switch without opt-in",
      brokerStatus: "403",
      brokerBody: '{"reason":"kill-switch"}',
      allowKillSwitchSkip: "false",
    },
    {
      name: "403 kill-switch with unset opt-in",
      brokerStatus: "403",
      brokerBody: '{"reason":"kill-switch"}',
      allowKillSwitchSkip: null,
    },
    {
      name: "403 unauthorized",
      brokerStatus: "403",
      brokerBody: '{"reason":"unauthorized"}',
      allowKillSwitchSkip: "true",
    },
    {
      name: "403 kill-switch prefix mismatch",
      brokerStatus: "403",
      brokerBody: '{"reason":"kill-switch-extra"}',
      allowKillSwitchSkip: "true",
    },
    {
      name: "403 non-string reason",
      brokerStatus: "403",
      brokerBody: '{"reason":["kill-switch"]}',
      allowKillSwitchSkip: "true",
    },
    {
      name: "403 non-JSON body",
      brokerStatus: "403",
      brokerBody: "kill-switch",
      allowKillSwitchSkip: "true",
    },
    {
      name: "401 even with kill-switch body",
      brokerStatus: "401",
      brokerBody: '{"reason":"kill-switch"}',
      allowKillSwitchSkip: "true",
    },
    {
      name: "500 internal error",
      brokerStatus: "500",
      brokerBody: '{"reason":"internal-error"}',
      allowKillSwitchSkip: "true",
    },
    {
      name: "500 even with kill-switch body",
      brokerStatus: "500",
      brokerBody: '{"reason":"kill-switch"}',
      allowKillSwitchSkip: "true",
    },
    {
      name: "network failure (curl exit 7)",
      brokerStatus: "000",
      brokerBody: "",
      curlExit: "7",
      allowKillSwitchSkip: "true",
    },
    {
      name: "invalid allow-kill-switch-skip value",
      brokerStatus: "200",
      brokerBody: '{"token":"ghs_merge_tok"}',
      allowKillSwitchSkip: "maybe",
    },
  ];

  for (const c of failCases) {
    const res = runMint(c);
    assert.notEqual(res.status, 0, `${c.name} must fail closed`);
    assert.equal(res.outputs.token, undefined, `${c.name} must emit no token`);
    assert.equal(
      res.outputs["skip-status"],
      undefined,
      `${c.name} must emit no skip-status`,
    );
    if (c.curlExit === "7") {
      assert.match(res.summary, /HTTP 000, reason: unknown/u);
    }
  }

  const { doc } = readMergeWorkflow();
  const job = doc.jobs["reconcile-merge"];
  const telemetryStep = job.steps.find((s) => s.id === "emit-telemetry");
  const mintFailCtx = {
    steps: {
      "factory-gate": { outcome: "success", outputs: { enabled: "true" } },
      mint: { outcome: "failure", outputs: {} },
      reconcile: { outcome: "skipped", outputs: {} },
    },
  };
  assert.equal(
    evaluate(telemetryStep.with["task-result"], mintFailCtx),
    "failure",
  );
  assert.equal(
    evaluate(job.outputs["auto-merge-status"], mintFailCtx),
    "skipped",
  );
});
