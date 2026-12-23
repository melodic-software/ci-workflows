import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveStaticAnalysisEnv } from "../actions/check-static-analysis/run.mjs";
import {
  main as checkTrustedTriggerMain,
  resolveTrustedTriggerEnv,
} from "../actions/check-trusted-trigger/check-trusted-trigger.mjs";
import {
  buildTelemetryPayload,
  resolveTelemetryEnv,
} from "../actions/publish-stage-telemetry/stage-payload.mjs";
import { resolvePublishCommitEnv } from "../actions/publish-verified-commit/run.mjs";
import { resolveReconcileEnv } from "../actions/reconcile-auto-merge/reconcile.mjs";
import { resolveAutomationCoreEnv } from "../actions/run-automation-core/cli.ts";
import {
  formatShellExports,
  loadOptionsOverlay,
  mergeActionOptions,
  parseOptionsObject,
  runMergeCli,
  shellQuote,
  stringifyOptionValue,
} from "./merge-action-options.mts";

const require = createRequire(import.meta.url);
const {
  readConfig: readClaudeConfig,
} = require("../actions/run-claude-cli/lane-config.cjs");
const selectCredential = require("../actions/select-model-credential/select.cjs");
const {
  reportLaneOutcome,
} = require("../actions/report-lane-outcome/report.cjs");

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "../..");
const SCRIPT_PATH = path.join(SCRIPTS_DIR, "merge-action-options.mts");

test("parseOptionsObject accepts JSON objects and rejects invalid or non-object JSON", () => {
  assert.deepEqual(parseOptionsObject('{"a":"b","n":2}', "options-json"), {
    a: "b",
    n: 2,
  });
  assert.throws(
    () => parseOptionsObject("{bad", "options-json"),
    /valid JSON/u,
  );
  assert.throws(() => parseOptionsObject("[]", "options-json"), /JSON object/u);
  assert.throws(
    () => parseOptionsObject('"str"', "options-json"),
    /JSON object/u,
  );
  assert.throws(
    () => parseOptionsObject("null", "options-json"),
    /JSON object/u,
  );
});

test("stringifyOptionValue normalizes strings, booleans, numbers, and JSON values", () => {
  assert.equal(stringifyOptionValue("abc"), "abc");
  assert.equal(stringifyOptionValue(true), "true");
  assert.equal(stringifyOptionValue(false), "false");
  assert.equal(stringifyOptionValue(42), "42");
  assert.equal(stringifyOptionValue(["a", "b"]), '["a","b"]');
  assert.throws(() => stringifyOptionValue(Number.NaN), /finite/u);
});

test("mergeActionOptions applies precedence: explicit legacy > options-json > payload-file > fallback > default", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-action-opts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payloadFile = path.join(dir, "payload.json");
  fs.writeFileSync(
    payloadFile,
    JSON.stringify({
      "fail-on-severity": "medium",
      persona: "auditor",
      config: ".github/from-payload.yaml",
      "degraded-fails": true,
    }),
    "utf8",
  );

  const specs = [
    {
      key: "fail-on-severity",
      envVar: "FAIL_ON_SEVERITY",
      defaultValue: "low",
    },
    { key: "persona", envVar: "PERSONA", defaultValue: "regular" },
    { key: "config", envVar: "CONFIG", defaultValue: "" },
    {
      key: "degraded-fails",
      envVar: "DEGRADED_FAILS",
      defaultValue: "false",
    },
    { key: "paths", envVar: "PATHS", defaultValue: ".github/workflows" },
  ] as const;

  const merged = mergeActionOptions({
    env: {
      FAIL_ON_SEVERITY: "high",
      PERSONA: "regular",
      CONFIG: "",
      DEGRADED_FAILS: "false",
      PATHS: ".github/workflows",
      OPTIONS_JSON: JSON.stringify({
        "fail-on-severity": "never",
        persona: "pedantic",
      }),
      OPTIONS_PAYLOAD_FILE: payloadFile,
    },
    specs,
    fallbackOptions: {
      paths: ".github/from-automation-json",
      config: ".github/from-automation.yaml",
    },
  });

  assert.equal(merged.FAIL_ON_SEVERITY, "high");
  assert.equal(merged.PERSONA, "pedantic");
  assert.equal(merged.CONFIG, ".github/from-payload.yaml");
  assert.equal(merged.DEGRADED_FAILS, "true");
  assert.equal(merged.PATHS, ".github/from-automation-json");
});

test("mergeActionOptions supports dynamic defaultEnvVar for GitHub expression defaults", () => {
  const specs = [
    {
      key: "base-ref",
      envVar: "BASE_REF",
      defaultEnvVar: "OPT_DEFAULT_BASE_REF",
    },
  ] as const;

  const fromOptions = mergeActionOptions({
    env: {
      BASE_REF: "main",
      OPT_DEFAULT_BASE_REF: "main",
      OPTIONS_JSON: JSON.stringify({ "base-ref": "release/v2" }),
    },
    specs,
  });
  assert.equal(fromOptions.BASE_REF, "release/v2");

  const explicitLegacyWins = mergeActionOptions({
    env: {
      BASE_REF: "hotfix",
      OPT_DEFAULT_BASE_REF: "main",
      OPTIONS_JSON: JSON.stringify({ "base-ref": "release/v2" }),
    },
    specs,
  });
  assert.equal(explicitLegacyWins.BASE_REF, "hotfix");
});

test("loadOptionsOverlay rejects forbidden secret keys in options-json and payload-file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-action-secret-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payloadFile = path.join(dir, "secret.json");
  fs.writeFileSync(
    payloadFile,
    JSON.stringify({ "api-key": "sk-not-allowed" }),
    "utf8",
  );

  assert.throws(
    () =>
      loadOptionsOverlay({
        env: { OPTIONS_JSON: JSON.stringify({ token: "ghs_secret" }) },
        forbiddenKeys: ["token"],
      }),
    /Secret input "token"/u,
  );

  assert.throws(
    () =>
      loadOptionsOverlay({
        env: { OPTIONS_PAYLOAD_FILE: payloadFile },
        forbiddenKeys: ["api-key", "subscription-token", "fallback-token"],
      }),
    /Secret input "api-key"/u,
  );
});

test("shell CLI safely quotes multiline values and single quotes and evaluates cleanly in bash", () => {
  const multiline = "line one\nline 'two' with $VAR and `backticks`";
  const output = runMergeCli(
    [
      "--shell",
      "--map",
      "paths=PATHS=.",
      "--map",
      "extra-globs=EXTRA_GLOBS=",
      "--forbid",
      "token",
    ],
    {
      PATHS: ".",
      EXTRA_GLOBS: "",
      OPTIONS_JSON: JSON.stringify({
        paths: "src docs",
        "extra-globs": multiline,
      }),
    },
  );
  assert.equal(
    output,
    `PATHS=${shellQuote("src docs")}\nEXTRA_GLOBS=${shellQuote(multiline)}\n`,
  );

  const probe = execFileSync(
    "bash",
    [
      "--norc",
      "--noprofile",
      "-euo",
      "pipefail",
      "-c",
      'eval "$MERGED"; printf "%s|%s" "$PATHS" "$EXTRA_GLOBS"',
    ],
    {
      env: { PATH: process.env.PATH, HOME: os.tmpdir(), MERGED: output },
      encoding: "utf8",
    },
  );
  assert.equal(probe, `src docs|${multiline}`);
});

test("CLI exits non-zero on invalid JSON or forbidden secret keys", () => {
  const badJson = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--shell", "--map", "paths=PATHS=."],
    {
      env: { PATH: process.env.PATH, OPTIONS_JSON: "{broken" },
      encoding: "utf8",
    },
  );
  assert.equal(badJson.status, 2);
  assert.match(badJson.stderr, /valid JSON/u);

  const secretKey = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--shell", "--map", "paths=PATHS=.", "--forbid", "token"],
    {
      env: {
        PATH: process.env.PATH,
        OPTIONS_JSON: JSON.stringify({ token: "nope" }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(secretKey.status, 2);
  assert.match(secretKey.stderr, /Secret input "token"/u);
});

test("formatShellExports rejects invalid environment variable names", () => {
  assert.throws(
    () => formatShellExports({ "bad-name": "1" }),
    /Invalid environment variable name/u,
  );
});

test("all 16 Wave 2D-2 composite actions and verify-trigger.yml declare options-json", () => {
  const actions = [
    "actionlint",
    "bump-versions",
    "check-jsonschema",
    "check-static-analysis",
    "gitleaks",
    "shellcheck",
    "typos",
    "zizmor",
    "check-trusted-trigger",
    "publish-stage-telemetry",
    "run-claude-cli",
    "select-model-credential",
    "publish-verified-commit",
    "reconcile-auto-merge",
    "report-lane-outcome",
    "run-automation-core",
  ];
  for (const name of actions) {
    const text = fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions", name, "action.yml"),
      "utf8",
    );
    assert.match(text, /^ {2}options-json:/mu, `${name} missing options-json`);
  }
  for (const name of ["check-trusted-trigger", "run-claude-cli"]) {
    const text = fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions", name, "action.yml"),
      "utf8",
    );
    assert.match(text, /^ {2}payload-file:/mu, `${name} missing payload-file`);
  }
  const verifyTrigger = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/verify-trigger.yml"),
    "utf8",
  );
  assert.match(verifyTrigger, /^ {6}options-json:/mu);
  assert.match(
    verifyTrigger,
    /options-json: \$\{\{ inputs\.options-json \}\}/u,
  );
});

test("check-static-analysis merges options-json with legacy override and rejects token", () => {
  const merged = resolveStaticAnalysisEnv({
    STATIC_ANALYSIS_TOOL: "",
    STATIC_ANALYSIS_TOOLS: "",
    STATIC_ANALYSIS_MODE: "auto",
    STATIC_ANALYSIS_ENABLED_BIOME: "false",
    BASE_REF: "main",
    OPT_DEFAULT_BASE_REF: "main",
    OPTIONS_JSON: JSON.stringify({
      tools: "biome,ruff",
      mode: "enforcing",
      "biome-enabled": true,
      "ruff-mode": "advisory",
      "base-ref": "release",
    }),
  });
  assert.equal(merged.STATIC_ANALYSIS_TOOLS, "biome,ruff");
  assert.equal(merged.STATIC_ANALYSIS_MODE, "enforcing");
  assert.equal(merged.STATIC_ANALYSIS_ENABLED_BIOME, "false");
  assert.equal(merged.STATIC_ANALYSIS_MODE_RUFF, "advisory");
  assert.equal(merged.BASE_REF, "release");
  assert.throws(
    () =>
      resolveStaticAnalysisEnv({
        OPTIONS_JSON: JSON.stringify({ token: "ghs_bad" }),
      }),
    /Secret input "token"/u,
  );
});

test("check-trusted-trigger merges options-json, payload-file, and automation.json defaults", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trusted-trigger-opts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payloadFile = path.join(dir, "trigger-payload.json");
  fs.writeFileSync(
    payloadFile,
    JSON.stringify({
      "app-label": "from-payload",
      "switch-expected-value": "false",
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "automation.json"),
    JSON.stringify({
      triggers: {
        "bot-sender-ids": "12345",
        "switch-name": "CLAUDE_EVALS_DISABLED",
        "app-label": "from-automation",
      },
    }),
    "utf8",
  );

  const merged = resolveTrustedTriggerEnv({
    GITHUB_WORKSPACE: dir,
    AUTOMATION_CONFIG_PATH: "automation.json",
    APP_LABEL: "",
    BOT_SENDER_IDS: "",
    ALLOW_SCHEDULE: "false",
    TRUSTED_WORKFLOW_RUN_CONCLUSIONS: "success",
    VERIFY_TRIGGER_SWITCH_NAME: "",
    VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE: "",
    OPTIONS_JSON: JSON.stringify({ "allow-schedule": true }),
    OPTIONS_PAYLOAD_FILE: payloadFile,
  });
  assert.equal(merged.APP_LABEL, "from-payload");
  assert.equal(merged.BOT_SENDER_IDS, "12345");
  assert.equal(merged.ALLOW_SCHEDULE, "true");
  assert.equal(merged.VERIFY_TRIGGER_SWITCH_NAME, "CLAUDE_EVALS_DISABLED");
  assert.equal(merged.VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE, "false");

  const standardsDir = path.join(dir, "standards");
  fs.mkdirSync(path.join(standardsDir, "components/trusted-actors"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(standardsDir, "components/trusted-actors/trusted-actors.json"),
    JSON.stringify({
      version: 1,
      actors: [{ id: 99, login: "owner", kind: "human" }],
    }),
    "utf8",
  );
  const eventPath = path.join(dir, "event.json");
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      sender: { id: 99, login: "owner" },
      repository: { full_name: "acme/demo", default_branch: "main" },
    }),
    "utf8",
  );
  const ghOut = path.join(dir, "github-output");
  fs.writeFileSync(ghOut, "", "utf8");

  const options = {
    env: {
      EVENT_NAME: "workflow_dispatch",
      EVENT_PATH: eventPath,
      STANDARDS_DIR: standardsDir,
      REPOSITORY: "acme/demo",
      REQUIRE_PR: "true",
      REQUIRE_KIND: "",
      AUTOMATION_CONFIG_PATH: "automation.json",
      VERIFY_TRIGGER_SWITCH_NAME: "",
      VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE: "",
      GITHUB_RUN_ID: "100",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: ghOut,
      OPTIONS_JSON: JSON.stringify({
        "require-pr": false,
        "require-kind": "human",
      }),
    },
    github: async (_method: string, apiPath: string) => {
      if (apiPath.includes("/contents/automation.json")) {
        return JSON.stringify({
          triggers: {
            "switch-name": "REMOTE_SWITCH_ENABLED",
            "switch-expected-value": "true",
          },
        });
      }
      if (apiPath.includes("/actions/runs/")) {
        return {
          id: 100,
          run_attempt: 1,
          triggering_actor: { id: 99, login: "owner" },
        };
      }
      return {};
    },
  };
  await checkTrustedTriggerMain(options);
  const outText = fs.readFileSync(ghOut, "utf8");
  assert.match(outText, /proceed<<[^\n]+\ntrue\n/u);
  assert.match(outText, /switch-name<<[^\n]+\nREMOTE_SWITCH_ENABLED\n/u);
  assert.match(outText, /switch-expected-value<<[^\n]+\ntrue\n/u);
});

test("publish-stage-telemetry merges options-json and derives file-stem paths", () => {
  const resolved = resolveTelemetryEnv({
    RUNNER_TEMP: "/tmp/runner",
    PIPELINE_NAME: "",
    TASK_NAME: "explicit-task",
    STAGE: "",
    TASK_RESULT: "",
    FILE_STEM: "",
    INCLUDE_ROLLUP: "false",
    WRITE_SUMMARY: "false",
    RETENTION_DAYS: "1",
    OPTIONS_JSON: JSON.stringify({
      "pipeline-name": "review-pull-request",
      "task-name": "overridden-by-legacy",
      stage: "code-review",
      "task-result": "success",
      "artifact-name": "telemetry-review",
      "file-stem": "code-review-1",
      "include-rollup": true,
      "write-summary": true,
      "retention-days": 3,
      turns: 7,
    }),
  });
  assert.equal(resolved.PIPELINE_NAME, "review-pull-request");
  assert.equal(resolved.TASK_NAME, "explicit-task");
  assert.equal(
    resolved.PAYLOAD_FILE,
    "/tmp/runner/telemetry-payload-code-review-1.json",
  );
  assert.equal(
    resolved.ROLLUP_FILE,
    "/tmp/runner/automation-telemetry-code-review-1/rollup.jsonl",
  );
  assert.equal(resolved.RETENTION_DAYS, "3");
  const payload = buildTelemetryPayload(resolved);
  assert.equal(payload.pipelineName, "review-pull-request");
  assert.equal(payload.taskName, "explicit-task");
  assert.equal(payload.turns, 7);
});

test("run-claude-cli merges options-json/payload-file while keeping secrets dedicated", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-opts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prompt = path.join(dir, "prompt.md");
  fs.writeFileSync(prompt, "Hello\n", "utf8");

  const config = readClaudeConfig({
    LANE_API_KEY: "sk-ant-test-0000",
    LANE_MODEL: "",
    LANE_EFFORT: "high",
    LANE_SANDBOX: "true",
    LANE_DISALLOW_MCP: "true",
    LANE_LIVE_LOG: "true",
    LANE_OTEL_RECEIVER: "false",
    LANE_BLOCK_OUTSIDE_READS: "false",
    LANE_WATCHDOG_MAX_WAIT_MS: "1800000",
    LANE_LEG_TIMEOUT_MINUTES: "30",
    LANE_CLI_VERSION: "2.1.302",
    LANE_CLI_PATH: "/usr/local/bin/claude",
    LANE_WORK_DIR: dir,
    GITHUB_WORKSPACE: dir,
    OPTIONS_JSON: JSON.stringify({
      lane: "code-review",
      role: "reviews",
      "prompt-file": prompt,
      model: "sonnet",
      effort: "low",
      "max-turns": 12,
      "permission-mode": "dontAsk",
      "otel-receiver": true,
    }),
  });
  assert.equal(config.lane, "code-review");
  assert.equal(config.role, "reviews");
  assert.equal(config.model, "sonnet");
  assert.equal(config.effort, "high");
  assert.equal(config.maxTurns, "12");
  assert.equal(config.otelReceiver, true);

  assert.throws(
    () =>
      readClaudeConfig({
        LANE_API_KEY: "sk-ant-test-0000",
        OPTIONS_JSON: JSON.stringify({ "api-key": "sk-forbidden" }),
      }),
    /Secret input "api-key"/u,
  );
});

test("select-model-credential, publish-verified-commit, reconcile-auto-merge, report-lane-outcome, and run-automation-core support options-json", async () => {
  const sel = await selectCredential.main({
    INPUT_LEG: "",
    INPUT_ROLE: "",
    INPUT_CREDENTIAL_SET: "false",
    INPUT_FALLBACK_SET: "false",
    OPTIONS_JSON: JSON.stringify({
      leg: "subscription",
      role: "reviews",
      "credential-set": true,
      "fallback-set": true,
    }),
  });
  assert.equal(sel.outputs.present, "true");
  assert.equal(sel.outputs["secret-name"], "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN");
  await assert.rejects(
    () =>
      selectCredential.main({
        OPTIONS_JSON: JSON.stringify({ "github-token": "ghs_nope" }),
      }),
    /Secret input "github-token"/u,
  );

  const commitEnv = resolvePublishCommitEnv({
    BRANCH: "",
    COMMIT_HEADLINE: "legacy headline",
    CREATE_BRANCH: "false",
    MAX_ATTEMPTS: "1",
    ENFORCE_RESTRICTED_PATHS: "true",
    OPTIONS_JSON: JSON.stringify({
      branch: "feat/demo",
      "commit-headline": "from options",
      "create-branch": true,
      "max-attempts": 3,
    }),
  });
  assert.equal(commitEnv.BRANCH, "feat/demo");
  assert.equal(commitEnv.COMMIT_HEADLINE, "legacy headline");
  assert.equal(commitEnv.CREATE_BRANCH, "true");
  assert.equal(commitEnv.MAX_ATTEMPTS, "3");
  assert.throws(
    () =>
      resolvePublishCommitEnv({
        OPTIONS_JSON: JSON.stringify({ token: "ghs_nope" }),
      }),
    /Secret input "token"/u,
  );

  const recEnv = resolveReconcileEnv({
    PR_NUMBER: "",
    HEAD_SHA: "",
    PIPELINE_OUTCOME: "",
    VERIFY_HOLD: "false",
    MERGE_ENABLED: "true",
    OPTIONS_JSON: JSON.stringify({
      "pr-number": 42,
      "head-sha": "b".repeat(40),
      "pipeline-outcome": "pass",
      "verify-hold": true,
    }),
  });
  assert.equal(recEnv.PR_NUMBER, "42");
  assert.equal(recEnv.HEAD_SHA, "b".repeat(40));
  assert.equal(recEnv.PIPELINE_OUTCOME, "pass");
  assert.equal(recEnv.VERIFY_HOLD, "true");

  const reportOutputs: Record<string, string> = {};
  const reportCore = {
    setOutput: (k: string, v: string) => {
      reportOutputs[k] = v;
    },
    error: () => {},
    warning: () => {},
    info: () => {},
    notice: () => {},
    setFailed: (msg: string) => {
      throw new Error(msg);
    },
  };
  reportLaneOutcome({
    core: reportCore,
    env: {
      LANE_OUTCOME: "",
      LANE_NAME: "",
      OPTIONS_JSON: JSON.stringify({
        outcome: "failure",
        lane: "Claude review",
        "known-failure-class": "timeout",
      }),
    },
  });
  assert.equal(reportOutputs.review_failed, "true");
  assert.equal(reportOutputs.failure_class, "timeout");

  const coreEnv = resolveAutomationCoreEnv({
    AUTOMATION_CONFIG_PATH: "automation.json",
    AUTOMATION_STAGE: "",
    AUTOMATION_ALLOW_WORKSPACE_OVERRIDE: "true",
    AUTOMATION_WRITE_SUMMARY: "true",
    OPTIONS_JSON: JSON.stringify({
      stage: "code-review",
      "allow-workspace-override": false,
      "write-summary": false,
      "entity-kind": "pr",
      "entity-id": 99,
    }),
  });
  assert.equal(coreEnv.AUTOMATION_STAGE, "code-review");
  assert.equal(coreEnv.AUTOMATION_ALLOW_WORKSPACE_OVERRIDE, "false");
  assert.equal(coreEnv.AUTOMATION_WRITE_SUMMARY, "false");
  assert.equal(coreEnv.AUTOMATION_ENTITY_KIND, "pr");
  assert.equal(coreEnv.AUTOMATION_ENTITY_ID, "99");
});

test("bash tool actions and preflight merge OPTIONS_JSON cleanly", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-tool-opts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const outFile = path.join(dir, "gh-out");
  const sumFile = path.join(dir, "gh-sum");
  fs.writeFileSync(outFile, "", "utf8");
  fs.writeFileSync(sumFile, "", "utf8");
  const preflight = spawnSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/reconcile-auto-merge/preflight.sh")],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GH_TOKEN: "ghs_test",
        IS_FORK: "false",
        PR_NUMBER: "",
        BASE_REF: "",
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: sumFile,
        OPTIONS_JSON: JSON.stringify({
          "is-fork": true,
          "pr-number": 77,
          "base-ref": "main",
        }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.match(fs.readFileSync(outFile, "utf8"), /auto-merge-reason=fork-pr/u);
  assert.match(fs.readFileSync(sumFile, "utf8"), /PR #77/u);

  const zizmorCheck = spawnSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/zizmor/run.sh")],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ZIZMOR: "/bin/true",
        VERSION: "9.9.9",
        PATHS: ".github/workflows .github/actions",
        FAIL_ON_SEVERITY: "low",
        PERSONA: "regular",
        DEGRADED_FAILS: "false",
        ZIZMOR_TOKEN: "tok",
        OPTIONS_JSON: JSON.stringify({ "fail-on-severity": "invalid-level" }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(zizmorCheck.status, 2);
  assert.match(zizmorCheck.stdout, /got 'invalid-level'/u);

  const checkSchema = spawnSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/check-jsonschema/run.sh")],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        VERSION: "0.40.0",
        OPTIONS_JSON: JSON.stringify({
          files: "nonexistent-wave2d2.json",
          "builtin-schema": "vendor.dependabot",
        }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(checkSchema.status, 1);
  assert.match(
    checkSchema.stdout,
    /files expanded to no existing paths: nonexistent-wave2d2\.json/u,
  );

  const shimDir = path.join(dir, "shims");
  fs.mkdirSync(shimDir);
  const bumpArgsFile = path.join(dir, "bump-args.txt");
  const bumpOutDir = path.join(dir, "bump-out");
  fs.mkdirSync(bumpOutDir);
  fs.writeFileSync(
    path.join(shimDir, "python3"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${bumpArgsFile}"\nprintf '{"bumps":[]}\\n' >"${bumpOutDir}/results.json"\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(shimDir, "jq"), "#!/usr/bin/env bash\necho 0\n", {
    mode: 0o755,
  });
  const bumpGhOut = path.join(dir, "bump-gh-out");
  fs.writeFileSync(bumpGhOut, "", "utf8");
  const bumpRun = spawnSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/bump-versions/run.sh")],
    {
      env: {
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        HOME: dir,
        GITHUB_ACTION_PATH: path.join(
          REPO_ROOT,
          ".github/actions/bump-versions",
        ),
        GITHUB_OUTPUT: bumpGhOut,
        BUMP_COMMAND: "prepare",
        BUMP_POLICY: ".github/version-bump/policy.yaml",
        STANDARDS_REF: "main",
        BUMP_OUT: ".work/version-bump",
        BUMP_ONLY: "",
        BUMP_DRY_RUN: "false",
        BUMP_APP_SLUG: "",
        OPTIONS_JSON: JSON.stringify({
          policy: "custom/policy.yaml",
          out: bumpOutDir,
          only: null,
          "dry-run": null,
        }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(bumpRun.status, 0, bumpRun.stderr);
  const bumpArgs = fs.readFileSync(bumpArgsFile, "utf8").split("\n");
  const policyIdx = bumpArgs.indexOf("--policy");
  assert.notEqual(policyIdx, -1);
  assert.equal(bumpArgs[policyIdx + 1], "custom/policy.yaml");

  const armBinDir = path.join(dir, "arm-bin");
  fs.mkdirSync(armBinDir);
  const armArgsFile = path.join(dir, "arm-args.txt");
  fs.writeFileSync(
    path.join(armBinDir, "python3"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${armArgsFile}"\n`,
    { mode: 0o755 },
  );
  fs.symlinkSync(process.execPath, path.join(armBinDir, "node"));
  for (const tool of ["bash", "dirname"]) {
    const toolPath = execFileSync("which", [tool], { encoding: "utf8" }).trim();
    fs.symlinkSync(toolPath, path.join(armBinDir, tool));
  }
  const armRun = spawnSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/bump-versions/run.sh")],
    {
      env: {
        PATH: armBinDir,
        HOME: dir,
        GITHUB_ACTION_PATH: path.join(
          REPO_ROOT,
          ".github/actions/bump-versions",
        ),
        GITHUB_OUTPUT: bumpGhOut,
        BUMP_COMMAND: "arm",
        BUMP_OUT: ".work/version-bump",
        OPTIONS_JSON: JSON.stringify({
          "pr-number": 2534,
          "app-slug": "melodic-version-bumps",
        }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(armRun.status, 0, armRun.stderr);
  const armArgs = fs.readFileSync(armArgsFile, "utf8").trim().split("\n");
  assert.deepEqual(armArgs.slice(-5), [
    "arm",
    "--pr",
    "2534",
    "--app-slug",
    "melodic-version-bumps",
  ]);
  const bumpActionYml = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/bump-versions/action.yml"),
    "utf8",
  );
  assert.match(
    bumpActionYml,
    /name: Set up Python\n\s+if: \$\{\{ inputs\.command == 'prepare' \|\| inputs\.command == 'arm' \}\}/u,
  );
});
