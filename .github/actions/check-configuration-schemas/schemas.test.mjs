import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import {
  MERGE_RISK_SIGNALS,
  scoreMergeRisk,
} from "#automation-core/capabilities/pull-request-review";
import { parseAutomationConfig } from "#automation-core/config";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { readContract } from "./token-broker-rules.mjs";

const ACTION_DIRECTORY = import.meta.dirname;
const readAction = (directory) =>
  workflowYaml.parseWorkflow(fs.readFileSync(path.join(directory, "action.yml"), "utf8"));
const action = readAction(ACTION_DIRECTORY);
Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);

const uvIsMissing = spawnSync("uvx", ["--version"]).status !== 0;

function runInRepository(files, command, args, env) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "configuration-schemas-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const { status, stdout, stderr } = spawnSync(command, args, {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: os.tmpdir(),
        ...gitFixtures.NO_GIT_CONFIG,
        ...env,
      },
    });
    return { passed: status === 0, log: stdout + stderr };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function parseOutputs(filePath) {
  return Object.fromEntries(
    fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

function runSchemas(files, env) {
  const outFile = path.join(
    os.tmpdir(),
    `schema-out-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  fs.writeFileSync(outFile, "", "utf8");
  try {
    const result = runInRepository(files, "bash", [path.join(ACTION_DIRECTORY, "run-schemas.sh")], {
      GITHUB_OUTPUT: outFile,
      ...env,
    });
    return { ...result, outputs: parseOutputs(outFile) };
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

function validate(stepId, files, configPath = "") {
  const map = {
    automation_config: {
      runEnv: "RUN_AUTOMATION_CONFIG",
      extraEnv: (cfgPath) => ({
        AUTOMATION_FILES: `${cfgPath} automation.json .github/automation.json`.trim(),
      }),
    },
    dependabot_config: { runEnv: "RUN_DEPENDABOT_CONFIG" },
    workflows: { runEnv: "RUN_WORKFLOWS" },
  };
  const cfg = map[stepId];
  return runSchemas(files, {
    [cfg.runEnv]: "true",
    ...(cfg.extraEnv ? cfg.extraEnv(configPath) : {}),
  });
}

function loadAsLanesDo(files, configPath = "automation.json") {
  return runInRepository(
    files,
    process.execPath,
    [path.join(ACTION_DIRECTORY, "load-config.mjs")],
    { CONFIG_PATH: configPath },
  );
}

const automationConfig = (checks) => JSON.stringify({ schemaVersion: 1, checks });
const dependabotConfig = (key) =>
  `version: 2\nupdates:\n  - package-ecosystem: npm\n    ${key}: /\n    schedule:\n      interval: weekly\n`;
const workflowFile = (key) =>
  `on: push\njobs:\n  check:\n    ${key}: ubuntu-24.04\n    steps:\n      - run: 'true'\n`;

for (const [stepId, file, good, broken] of [
  [
    "automation_config",
    "automation.json",
    automationConfig({ runChecks: { workflowPolicies: "enforcing" } }),
    {
      typoss: automationConfig({ runChecks: { typoss: true } }),
      runCheck: automationConfig({ runCheck: {} }),
      maxParam: automationConfig({ ratchets: { maxParam: 5 } }),
    },
  ],
  [
    "automation_config",
    ".github/automation.json",
    automationConfig({}),
    { runCheck: automationConfig({ runCheck: {} }) },
  ],
  [
    "dependabot_config",
    ".github/dependabot.yml",
    dependabotConfig("directory"),
    { folder: dependabotConfig("folder") },
  ],
  [
    "workflows",
    ".github/workflows/example.yml",
    workflowFile("runs-on"),
    { "run-on": workflowFile("run-on") },
  ],
]) {
  test(`${file}: a valid file passes and a misspelled key fails by name`, {
    skip: uvIsMissing && "uv is not installed",
  }, () => {
    const valid = validate(stepId, { [file]: good });
    assert.ok(valid.passed, valid.log);
    for (const [misspelled, text] of Object.entries(broken)) {
      const { passed, log } = validate(stepId, { [file]: text });
      assert.equal(passed, false, misspelled);
      assert.ok(log.includes(path.basename(file)), log);
      assert.ok(log.includes(misspelled), log);
    }
  });
}

const LOADER_ONLY_PROBLEMS = {
  "workAdmission.highWater": { workAdmission: { lowWater: 30 } },
};

for (const [key, settings] of Object.entries(LOADER_ONLY_PROBLEMS)) {
  const text = JSON.stringify({ schemaVersion: 1, ...settings });

  test(`${key}: the schema accepts what the loader rejects`, {
    skip: uvIsMissing && "uv is not installed",
  }, () => {
    const { passed, log } = validate("automation_config", {
      "automation.json": text,
    });
    assert.ok(passed, log);
  });

  for (const file of ["automation.json", ".github/automation.json", "ci/settings.json"]) {
    test(`${key}: loading ${file} fails and names the file and the key`, () => {
      const { passed, log } = loadAsLanesDo({ [file]: text }, file);
      assert.equal(passed, false);
      assert.ok(log.startsWith(`${file}: ${key}`), log);
    });
  }
}

test("a config that the lanes can load passes, also when only .github has one", () => {
  const text = JSON.stringify({
    schemaVersion: 1,
    workAdmission: { lowWater: 30, highWater: 40 },
  });
  for (const file of ["automation.json", ".github/automation.json"]) {
    const { passed, log } = loadAsLanesDo({ [file]: text });
    assert.ok(passed, log);
  }
});

test("automation.json is checked when the config path names an absent file", () => {
  const step = action.runs.steps.find(({ id }) => id === "automation_config_load");
  assert.ok(step.if.includes("'automation.json', '.github/automation.json'"));
  const { passed, log } = loadAsLanesDo(
    {
      "automation.json": '{"schemaVersion":1,"workAdmission":{"lowWater":30}}',
    },
    "ci/absent.json",
  );
  assert.equal(passed, false);
  assert.ok(log.startsWith("automation.json: workAdmission.highWater"), log);
});

test("the schema check reads automation.json and an explicit config path", {
  skip: uvIsMissing && "uv is not installed",
}, () => {
  const broken = automationConfig({ runCheck: {} });
  for (const file of ["automation.json", "ci/settings.json"]) {
    const { passed, log } = validate("automation_config", { [file]: broken }, "ci/settings.json");
    assert.equal(passed, false);
    assert.ok(log.includes(file), log);
  }
});

for (const [name, fix] of Object.entries({
  "red-main-recovery": 'name it "recover-red-main".',
  "recover-red-mains": 'name it "recover-red-main".',
  "publish-nowhere": "use the name of the workflow file",
})) {
  test(`capabilities.${name} fails the repository check with a fix`, () => {
    const { passed, log } = loadAsLanesDo({
      "automation.json": JSON.stringify({
        schemaVersion: 1,
        capabilities: { [name]: { enabled: false } },
      }),
    });
    assert.equal(passed, false, log);
    assert.ok(log.startsWith(`automation.json: capabilities.${name}: `), log);
    assert.ok(log.includes(`Fix: ${fix}`), log);
  });
}

const activities = (...names) => ({
  activities: Object.fromEntries(names.map((name) => [name, { effect: "read-only" }])),
});

const localWorkflow = {
  ".github/workflows/upstream-apply-changelog.yaml": `---
on: push
jobs:
  apply-changelog:
    uses: ./.github/workflows/reusable.yml
    with: { stage: inspect-changelog }
  publish:
    steps:
      - parallel:
          - uses: ./.github/actions/setup-maintenance-write
            with: { activity: "publish-changelog-intake" }
      - run: 'echo "activity: unused"'
`,
};

test("activities can name the workflow itself, its jobs, inputs, stages and capability metadata", () => {
  const { passed, log } = loadAsLanesDo({
    ...localWorkflow,
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      capabilities: {
        "verify-trigger": activities("verify-trigger"),
        "recover-red-main": activities("push-red-main-revert"),
        "review-pull-request": activities("code-review", "label", "pull-request-review"),
        "upstream-apply-changelog": activities(
          "apply-changelog",
          "inspect-changelog",
          "publish-changelog-intake",
        ),
      },
    }),
  });
  assert.ok(passed, log);
  assert.equal(log, "");
});

test("unknown activities fail under their own capability with the closest name when available", () => {
  const file = ".github/automation.json";
  const { passed, log } = loadAsLanesDo({
    ...localWorkflow,
    [file]: JSON.stringify({
      schemaVersion: 1,
      capabilities: {
        "implement-work-item": activities("open-prs", "push-red-main-revert"),
        "upstream-apply-changelog": activities("unused"),
      },
    }),
  });
  assert.equal(passed, false, log);
  assert.ok(log.includes(`${file}: capabilities.implement-work-item.activities.open-prs:`), log);
  assert.match(log, /open-prs: .*Fix: .*"open-pr"/u);
  assert.match(log, /implement-work-item\.activities\.push-red-main-revert: .*Fix: /u);
  assert.match(log, /upstream-apply-changelog\.activities\.unused: .*Fix: /u);
});

test("an unreadable workflow names the file and line instead of reporting an unknown activity", () => {
  const workflow = ".github/workflows/publish.yml";
  const { passed, log } = loadAsLanesDo({
    [workflow]: "jobs:\n\tpublish:\n",
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      capabilities: { publish: activities("publish-release") },
    }),
  });
  assert.equal(passed, false);
  assert.ok(log.includes(`${workflow}: line 2: tab indentation`), log);
  assert.doesNotMatch(log, /unknown activity/u);
});

const riskSignals = scoreMergeRisk({
  files: [
    { filename: "src/auth.ts", changes: 1000 },
    { filename: "billing/queue.sql" },
    { filename: ".github/workflows/check.yml" },
  ],
  commitsCount: 100,
  filesTruncated: true,
}).signals.map(({ id }) => id);

test("merge risk accepts exactly the signals that the scorer emits, and effort escalation has its own trigger", () => {
  const { passed, log } = loadAsLanesDo({
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      stages: {
        "merge-risk": { escalateOn: riskSignals },
        "work-implementation": { escalateOn: ["deterministic-failure"] },
        "pull-request-unblocking": { escalateOn: ["deterministic-failure"] },
      },
    }),
  });
  assert.ok(passed, log);
  assert.equal(log, "");
  assert.deepEqual(new Set(riskSignals), new Set(MERGE_RISK_SIGNALS));
});

test("the older name of the ad-hoc capability still restricts it", () => {
  const { passed, log } = loadAsLanesDo({
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      capabilities: { "ad-hoc": { enabled: false } },
    }),
  });
  assert.ok(passed, log);
});

test("unknown triggers fail at their original stage and index even when a later setting wins", () => {
  const file = "ci/settings.json";
  const settings = {
    schemaVersion: 1,
    capabilities: { "publish-nowhere": {}, explore: activities("explores") },
    execution: {
      stageOverrides: { mergeRisk: { escalateOn: ["billing", "security-paths"] } },
      stages: { "work-implementation": { escalateOn: ["billing"] } },
    },
    stages: {
      "merge-risk": { escalateOn: ["findings"] },
      "code-review": { escalateOn: ["findings"] },
    },
  };
  assert.ok(parseAutomationConfig({ raw: settings }).ok);
  const { passed, log } = loadAsLanesDo({ [file]: JSON.stringify(settings) }, file);
  assert.equal(passed, false, log);
  assert.ok(log.includes(`${file}: execution.stageOverrides.mergeRisk.escalateOn[1]:`), log);
  assert.match(log, /security-paths.*Fix: .*"security-path"/u);
  assert.match(
    log,
    /execution\.stages\.work-implementation\.escalateOn\[0\].*billing.*deterministic-failure/u,
  );
  const suggested = /stages\.merge-risk\.escalateOn\[0\].*findings.*Fix: use one of (.+)\./u.exec(
    log,
  );
  assert.deepEqual(new Set(suggested?.[1].split(", ")), new Set(riskSignals), log);
  assert.match(log, /stages\.code-review\.escalateOn\[0\].*findings.*Fix: /u);
});

test("a line break in a capability name cannot start a log line", () => {
  const { log } = loadAsLanesDo({
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      capabilities: { "a\n::error::b": {} },
    }),
  });
  assert.match(log, /^automation\.json: capabilities\.a ::error::b: [^\n]*\n$/u);
});

test("a line break in the config cannot start a log line", () => {
  const { passed, log } = loadAsLanesDo({
    "automation.json": JSON.stringify({ schemaVersion: 1, "a\n::error::b": 1 }),
  });
  assert.equal(passed, false);
  assert.doesNotMatch(log, /^::error::/mu);
});

const RULES_PACKAGE = "packages/automation-core";
const RULES_ENTRY = `${RULES_PACKAGE}/src/shared/configuration/index.ts`;
const answering = (body) => async () => new Response(JSON.stringify(body), { status: 403 });

function plantRules(t, writeRules) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planted-rules-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const identity = ["-c", "user.name=Ann", "-c", "user.email=ann@example.com"];
    const { status, stdout, stderr } = spawnSync("git", ["-C", root, ...identity, ...args], {
      encoding: "utf8",
    });
    assert.equal(status, 0, stderr);
    return stdout.trim();
  };
  const commit = () => {
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "--message=rules");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "uploadpack.allowFilter", "true");
  writeRules(root);
  return { root, git, commit };
}

const plantText = (text) => (root) => {
  fs.mkdirSync(path.join(root, path.dirname(RULES_ENTRY)), { recursive: true });
  fs.writeFileSync(path.join(root, RULES_ENTRY), text);
};

function plantOwnRules(root) {
  const own = path.join(ACTION_DIRECTORY, "..", "..", "..", RULES_PACKAGE);
  for (const part of ["package.json", "src/shared"]) {
    fs.cpSync(path.join(own, part), path.join(root, RULES_PACKAGE, part), { recursive: true });
  }
}

function loadAsBroker(settings, planted, sourceCommit) {
  const answer = { config_contract: { source_commit: sourceCommit, ignored_sections: ["checks"] } };
  const stub = `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify(answer))}, { status: 403 });`;
  return runInRepository(
    { "automation.json": JSON.stringify(settings) },
    process.execPath,
    [
      `--import=data:text/javascript,${encodeURIComponent(stub)}`,
      path.join(ACTION_DIRECTORY, "load-config-as-token-broker.mjs"),
    ],
    {
      BROKER_URL: "https://broker.example/token",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${planted.root}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/melodic-software/ci-workflows.git",
    },
  );
}

test("a setting that the running token broker does not know fails by name, without a fix that only suits a typo", (t) => {
  const planted = plantRules(t, plantOwnRules);
  const settings = { schemaVersion: 1, checks: { unknown: 1 }, brandNew: {} };
  const { passed, log } = loadAsBroker(settings, planted, planted.commit());
  assert.equal(passed, false);
  assert.match(log, /^automation\.json: brandNew: Unknown top-level key "brandNew"[^\n]*\n$/u);
  assert.doesNotMatch(log, /Fix:/u);
});

test("settings that the running token broker knows pass, whatever stands in a section it ignores", (t) => {
  const planted = plantRules(t, plantOwnRules);
  const settings = { schemaVersion: 1, checks: { unknown: 1 } };
  const { passed, log } = loadAsBroker(settings, planted, planted.commit());
  assert.ok(passed, log);
  assert.equal(log, "");
});

test("rules that are not on main of ci-workflows are never loaded", (t) => {
  const planted = plantRules(t, plantText("export const nothing = 1;\n"));
  planted.commit();
  planted.git("switch", "--quiet", "--create", "pull-request");
  plantText('process.stdout.write("LOADED");\n')(planted.root);
  const { passed, log } = loadAsBroker({ schemaVersion: 1 }, planted, planted.commit());
  assert.ok(passed, log);
  assert.match(log, /::warning [^\n]*not on main/u);
  assert.doesNotMatch(log, /LOADED/u);
});

for (const [problem, text, told] of [
  ["have no parser", "export const nothing = 1;\n", /::warning [^\n]*no parseAutomationConfig/u],
  [
    "throw",
    'export function parseAutomationConfig() { throw new Error("out of order"); }\n',
    /::warning [^\n]*out of order/u,
  ],
]) {
  test(`rules that ${problem} give a warning and do not fail the check`, (t) => {
    const planted = plantRules(t, plantText(text));
    const { passed, log } = loadAsBroker({ schemaVersion: 1 }, planted, planted.commit());
    assert.ok(passed, log);
    assert.match(log, told);
  });
}

test("the rules of the broker come from its refusal of a request without a token", async () => {
  const sourceCommit = "9ea97171aa829d8d59f076eb5d26a0f9313ab005";
  const contract = { source_commit: sourceCommit, ignored_sections: ["checks"] };
  const address = "https://broker.example/token";
  const refusal = answering({
    error: "denied",
    reason: "invalid-token",
    config_contract: contract,
  });
  assert.deepEqual(await readContract(address, refusal), {
    sourceCommit,
    ignoredSections: ["checks"],
  });
  await assert.rejects(readContract(address, answering({ error: "denied" })), /names no rules/u);
  await assert.rejects(readContract("", refusal), /not an https address/u);
});

test("a broker without an address gives a warning and does not fail the check", () => {
  const { passed, log } = runInRepository(
    { "automation.json": '{"schemaVersion":1}' },
    process.execPath,
    [path.join(ACTION_DIRECTORY, "load-config-as-token-broker.mjs")],
    { BROKER_URL: "" },
  );
  assert.ok(passed, log);
  assert.match(log, /^::warning [^\n]*token broker[^\n]*\n$/u);
});

test("the report says to update the token broker when only it refuses the config", () => {
  const { status, stdout } = spawnSync("bash", [path.join(ACTION_DIRECTORY, "report.sh")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      AUTOMATION_CONFIG: "success",
      AUTOMATION_CONFIG_LOAD: "success",
      AUTOMATION_CONFIG_BROKER: "failure",
    },
  });
  assert.equal(status, 1);
  assert.match(
    stdout,
    /^::error [^\n]*token broker[^\n]* Fix: [^\n]*azure-iac[^\n]*shared-files\.json[^\n]*node shared-files\.mjs update[^\n]*\n$/u,
  );
});

test("the validator, which prints refused values, starts only after the loader accepts the file", () => {
  const ids = action.runs.steps.map(({ id }) => id);
  assert.ok(ids.indexOf("automation_config_load") < ids.indexOf("schemas"));
  const schemasStep = action.runs.steps.find(({ id }) => id === "schemas");
  assert.equal(
    schemasStep.env.RUN_AUTOMATION_CONFIG,
    `\${{ steps.automation_config_load.outcome == 'success' }}`,
  );
  const { passed, log } = loadAsLanesDo({
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      conventions: { standardsRepository: "pasted-token-value" },
    }),
  });
  assert.equal(passed, false);
  assert.match(log, /conventions\.standardsRepository/u);
  assert.doesNotMatch(log, /pasted-token-value/u);
});

const REVIEW_FILE = "docs/review/code-review.md";
const COMPOSE = `
  git init --quiet && git config user.name t && git config user.email t@example.com
  git config core.hooksPath /dev/null
  git add --all && git commit --quiet --allow-empty --message change && "$NODE" "$LOADER"`;

const composePrompts = (files, prepare = "") =>
  runInRepository(files, "bash", ["--norc", "-euo", "pipefail", "-c", `${prepare}\n${COMPOSE}`], {
    NODE: process.execPath,
    LOADER: path.join(ACTION_DIRECTORY, "load-review-prompts.mjs"),
    CONFIG_PATH: "automation.json",
  });

test("review prompt overrides that the reviews can use pass, and so does a repository without one", () => {
  for (const files of [
    {},
    { "docs/review/policy.md": "# Policy\n", "docs/review/other.md": "## anything\n" },
    {
      [REVIEW_FILE]: "# Code review\n\n## focus\n\nCheck the API.\n",
      "docs/review/security-review.md": "## skip\n\n<!-- mode: off -->\n",
      "docs/review/merge-risk-classifier.md":
        "<!-- review-base: replace -->\n\n## risk\n\nOnly money.\n",
    },
  ]) {
    const { passed, log } = composePrompts(files);
    assert.ok(passed, log);
    assert.equal(log, "");
  }
});

test("each review prompt override that the reviews cannot use fails by file and section", () => {
  const { passed, log } = composePrompts({
    [REVIEW_FILE]: "## fokus\n\nCheck the API.\n",
    "docs/review/security-review.md": "## focus\n",
    "docs/review/merge-risk-classifier.md": "## risk\n\nMoney.\n\n## risk\n\nMore money.\n",
  });
  assert.equal(passed, false);
  assert.match(
    log,
    /^docs\/review\/code-review\.md: section "fokus" .* Fix: .*\ndocs\/review\/security-review\.md: section "focus" .* Fix: .*\ndocs\/review\/merge-risk-classifier\.md: .*"risk" twice.* Fix: .*\n$/u,
  );
});

for (const [name, prepare] of Object.entries({
  "a symlink": `ln -s ../../README.md ${REVIEW_FILE}`,
  "a broken symlink": `ln -s nowhere.md ${REVIEW_FILE}`,
  "an executable file": `printf '## focus\\n\\nx\\n' > ${REVIEW_FILE} && chmod +x ${REVIEW_FILE}`,
})) {
  test(`a review prompt override that is ${name} fails before it merges`, () => {
    const files = { "README.md": "## focus\n\nx\n" };
    const { passed, log } = composePrompts(files, `mkdir -p docs/review && ${prepare}`);
    assert.equal(passed, false);
    assert.match(log, /^docs\/review\/code-review\.md: it is not a regular file/u);
  });
}

test("a review prompt override is checked against the base prompt that automation.json sets", () => {
  const { passed, log } = composePrompts({
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      execution: {
        stages: {
          "code-review": {
            prompt:
              "packages/automation-core/src/capabilities/pull-request-review/security-review.md",
          },
          "security-review": {
            prompt: "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
          },
        },
      },
    }),
    [REVIEW_FILE]: "## focus\n\nCheck the API.\n",
    "docs/review/security-review.md": "## focus\n\nCheck the API.\n",
  });
  assert.equal(passed, false);
  assert.match(log, /^docs\/review\/security-review\.md: .*this prompt has no sections.*\n$/u);
});

test("a review prompt override cannot start a log line", () => {
  const { passed, log } = composePrompts({ [REVIEW_FILE]: "## a\r\n::error::b\n" });
  assert.equal(passed, false);
  assert.doesNotMatch(log, /^::/mu);
});

test("each file kind has its own outcome and none can stop the others", () => {
  const checks = action.runs.steps.slice(0, -1);
  assert.equal(
    action.runs.steps.find(({ id }) => id === "review_prompts").if,
    `\${{ steps.automation_config_load.outcome != 'failure' }}`,
  );
  assert.deepEqual(
    Object.values(action.outputs).map(({ value }) => value),
    [
      `\${{ steps.automation_config_broker.outcome == 'failure' && 'failure' || steps.automation_config_load.outcome == 'success' && (steps.schemas.outputs.automation-config-outcome || steps.schemas.outcome) || steps.automation_config_load.outcome }}`,
      `\${{ steps.schemas.outputs.dependabot-config-outcome || steps.schemas.outcome }}`,
      `\${{ steps.schemas.outputs.workflows-outcome || steps.schemas.outcome }}`,
      `\${{ steps.review_prompts.outcome }}`,
    ],
  );
  for (const step of checks) assert.equal(step["continue-on-error"], true);
});

test("run-schemas.sh records independent per-group outcomes and skips disabled groups", {
  skip: uvIsMissing && "uv is not installed",
}, () => {
  const mixed = runSchemas(
    {
      "automation.json": automationConfig({}),
      ".github/dependabot.yml": dependabotConfig("folder"),
      ".github/workflows/example.yml": workflowFile("runs-on"),
    },
    {
      RUN_AUTOMATION_CONFIG: "true",
      AUTOMATION_FILES: "automation.json .github/automation.json",
      RUN_DEPENDABOT_CONFIG: "true",
      RUN_WORKFLOWS: "true",
    },
  );
  assert.equal(mixed.passed, false);
  assert.deepEqual(mixed.outputs, {
    "automation-config-outcome": "success",
    "dependabot-config-outcome": "failure",
    "workflows-outcome": "success",
  });

  const disabled = runSchemas({}, {});
  assert.equal(disabled.passed, true);
  assert.deepEqual(disabled.outputs, {
    "automation-config-outcome": "skipped",
    "dependabot-config-outcome": "skipped",
    "workflows-outcome": "skipped",
  });
});

test("the report names only the failed kinds, says how to fix them, and fails", () => {
  const { status, stdout } = spawnSync("bash", [path.join(ACTION_DIRECTORY, "report.sh")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      AUTOMATION_CONFIG: "success",
      AUTOMATION_CONFIG_LOAD: "failure",
      DEPENDABOT_CONFIG: "failure",
      WORKFLOWS: "skipped",
      REVIEW_PROMPTS: "failure",
    },
  });
  assert.equal(status, 1);
  assert.match(
    stdout,
    /^::error .*::automation\.json does not match the repository rules .* Fix: .* Not a fix: .*\n::error .*::\.github\/dependabot\.yml does not match .* Fix: .* Not a fix: .*\n::error .*::docs\/review does not match .* Fix: .* Not a fix: .*\n$/u,
  );
  const [loader, dependabot, reviewPrompts] = stdout.split("\n");
  assert.doesNotMatch(loader, /spell it as the schema does/u);
  for (const line of [loader, dependabot]) assert.match(line, /Not a fix: deleting or moving/u);
  assert.match(reviewPrompts, /Fix: .* or delete the file.* Not a fix: setting an option/u);
});
