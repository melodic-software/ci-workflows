"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const checkRunnerRolesScript = require("./check-runner-roles.cjs");
const { loadStandardsEngine, loadStandardsEngineFromRoot } = require("./load-standards-engine.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const verifyActionsLockScript = require("./verify-actions-lock.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const RUNNER_ROLES_ACTION = path.join(REPO_ROOT, ".github/actions/check-runner-roles/index.cjs");
const ACTIONS_LOCK_ACTION = path.join(REPO_ROOT, ".github/actions/verify-actions-lock/index.cjs");
const RUNNER_ROLES_ENGINE = "components/runner-roles/check-runner-roles.mjs";
const ACTIONS_LOCK_ENGINE = "components/actions-lock/verify-actions-lock.mjs";

const STUB_RUNNER_ROLES_ACTION_ENGINE = `import { parseDocument } from "yaml";
export function main(argv = [], env = process.env, log = (line) => process.stdout.write(line + "\\n")) {
  const parsed = parseDocument("engine: canonical-runner-roles\\n").toJS();
  log(JSON.stringify({
    engine: parsed.engine,
    argv,
    root: env.INPUT_ROOT ?? "",
    visibility: env.INPUT_VISIBILITY ?? "",
    variables: env.INPUT_VARIABLES,
    strict: env.INPUT_STRICT ?? "",
    standardsRoot: env.INPUT_STANDARDS_ROOT || env["INPUT_STANDARDS-ROOT"] || "",
  }));
  return env.INPUT_STRICT === "true" ? 1 : 0;
}
`;

const STUB_ACTIONS_LOCK_ACTION_ENGINE = `import { parseDocument } from "yaml";
export function main(argv = [], env = process.env) {
  const parsed = parseDocument("engine: canonical-actions-lock\\n").toJS();
  process.stdout.write(JSON.stringify({
    engine: parsed.engine,
    argv,
    root: env.INPUT_ROOT ?? "",
    lockfile: env.INPUT_LOCKFILE ?? "",
    requireAllWorkflows: env["INPUT_REQUIRE-ALL-WORKFLOWS"] ?? "",
    allowLocalActions: env["INPUT_ALLOW-LOCAL-ACTIONS"] ?? "",
    requireLockfile: env["INPUT_REQUIRE-LOCKFILE"] ?? "",
  }) + "\\n");
  return env["INPUT_REQUIRE-LOCKFILE"] === "invalid" ? 2 : 0;
}
`;

const STUB_RUNNER_ROLES_SCRIPT_ENGINE = `export function loadRunnerRolesCatalog(opts) {
  return { roles: new Map(), modelSecrets: new Set(), source: "delegated:" + opts.standardsRoot };
}
export function checkRunnerRoles(opts) {
  return { findings: [{ message: "delegated:" + opts.root }], checkedWorkflows: 7 };
}
export function main(_argv, env, log) {
  log("delegated-main:" + (env.INPUT_STANDARDS_ROOT || env["INPUT_STANDARDS-ROOT"] || "") + ":" + env.INPUT_VARIABLES);
  return 0;
}
`;

const STUB_ACTIONS_LOCK_SCRIPT_ENGINE = `export function verifyActionsLock(opts) {
  return {
    status: "ok",
    lockfilePath: opts.lockfilePath,
    checkedWorkflows: 3,
    checkedDependencies: 9,
    findings: [],
    lockfile: { delegated: true },
  };
}
export function main(_argv, env) {
  process.stdout.write("delegated-lock:" + (env.INPUT_ROOT || "") + "\\n");
  return 0;
}
`;

const STUB_UNREACHABLE_ENGINE = "export function main() { return 99; }\n";

function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
}

function makeFixture(prefix, files) {
  const root = makeTemporaryDirectory(prefix);
  writeFiles(root, files);
  return root;
}

function runNode(scriptPath, args, env) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    env: { PATH: "", ...env },
  });
}

test("check-runner-roles action delegates to canonical standards engine with offline yaml resolution", () => {
  const standardsRoot = makeFixture("standards-runner-roles-", {
    [RUNNER_ROLES_ENGINE]: STUB_RUNNER_ROLES_ACTION_ENGINE,
  });

  const okRun = runNode(RUNNER_ROLES_ACTION, [], {
    INPUT_ROOT: "/tmp/repo",
    INPUT_VISIBILITY: "private",
    "INPUT_STANDARDS-ROOT": standardsRoot,
  });
  assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
  assert.deepEqual(JSON.parse(okRun.stdout.trim()), {
    engine: "canonical-runner-roles",
    argv: [],
    root: "/tmp/repo",
    visibility: "private",
    variables: "",
    strict: "",
    standardsRoot,
  });

  const strictRun = runNode(RUNNER_ROLES_ACTION, ["--strict"], {
    INPUT_ROOT: "/tmp/repo",
    INPUT_VISIBILITY: "internal",
    INPUT_VARIABLES: '{"RUNNER_ROLE_LIGHT":"ubuntu-slim"}',
    INPUT_STRICT: "true",
    STANDARDS_DIR: standardsRoot,
  });
  assert.equal(strictRun.status, 1, strictRun.stdout + strictRun.stderr);
  assert.deepEqual(JSON.parse(strictRun.stdout.trim()), {
    engine: "canonical-runner-roles",
    argv: ["--strict"],
    root: "/tmp/repo",
    visibility: "internal",
    variables: '{"RUNNER_ROLE_LIGHT":"ubuntu-slim"}',
    strict: "true",
    standardsRoot,
  });
});

test("verify-actions-lock action delegates to canonical standards engine with offline yaml resolution", () => {
  const standardsRoot = makeFixture("standards-actions-lock-", {
    [ACTIONS_LOCK_ENGINE]: STUB_ACTIONS_LOCK_ACTION_ENGINE,
  });

  const okRun = runNode(ACTIONS_LOCK_ACTION, ["--json"], {
    INPUT_ROOT: "/tmp/repo",
    INPUT_LOCKFILE: ".github/workflows/actions.lock",
    "INPUT_REQUIRE-ALL-WORKFLOWS": "true",
    "INPUT_ALLOW-LOCAL-ACTIONS": "false",
    "INPUT_REQUIRE-LOCKFILE": "when-eligible",
    "INPUT_STANDARDS-ROOT": standardsRoot,
  });
  assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
  assert.deepEqual(JSON.parse(okRun.stdout.trim()), {
    engine: "canonical-actions-lock",
    argv: ["--json"],
    root: "/tmp/repo",
    lockfile: ".github/workflows/actions.lock",
    requireAllWorkflows: "true",
    allowLocalActions: "false",
    requireLockfile: "when-eligible",
  });

  const badRun = runNode(ACTIONS_LOCK_ACTION, [], {
    "INPUT_REQUIRE-LOCKFILE": "invalid",
    STANDARDS_DIR: standardsRoot,
  });
  assert.equal(badRun.status, 2, badRun.stdout + badRun.stderr);
});

test("explicit standards-root without an engine is not hijacked by ambient STANDARDS_DIR", () => {
  const explicitWithoutEngine = makeFixture("standards-explicit-no-engine-", {
    "components/runner-roles/runner-roles.json": "{}",
  });
  const ambientWithEngine = makeFixture("standards-ambient-engine-", {
    [RUNNER_ROLES_ENGINE]: STUB_UNREACHABLE_ENGINE,
  });

  assert.equal(
    loadStandardsEngine(
      {
        "INPUT_STANDARDS-ROOT": explicitWithoutEngine,
        STANDARDS_DIR: ambientWithEngine,
      },
      RUNNER_ROLES_ENGINE,
    ),
    null,
  );
  assert.equal(loadStandardsEngineFromRoot("", RUNNER_ROLES_ENGINE), null);

  const cacheDirWithoutEngine = makeFixture("standards-cache-root-", {
    "deadbeef/README.md": "nested checkout\n",
  });
  assert.equal(
    loadStandardsEngine({ STANDARDS_DIR: cacheDirWithoutEngine }, ACTIONS_LOCK_ENGINE),
    null,
  );
});

test("standalone script helpers delegate when standardsRoot or STANDARDS_DIR ships the canonical engine", () => {
  const standardsRoot = makeFixture("standards-script-delegation-", {
    [RUNNER_ROLES_ENGINE]: STUB_RUNNER_ROLES_SCRIPT_ENGINE,
    [ACTIONS_LOCK_ENGINE]: STUB_ACTIONS_LOCK_SCRIPT_ENGINE,
  });

  assert.equal(
    checkRunnerRolesScript.loadRunnerRolesCatalog({ standardsRoot }).source,
    `delegated:${standardsRoot}`,
  );
  assert.deepEqual(
    checkRunnerRolesScript.checkRunnerRoles({ root: "/repo", isPublic: true, standardsRoot }),
    { findings: [{ message: "delegated:/repo" }], checkedWorkflows: 7 },
  );

  const lines = [];
  assert.equal(
    checkRunnerRolesScript.main({ STANDARDS_DIR: standardsRoot }, (line) => lines.push(line)),
    0,
  );
  assert.deepEqual(lines, [`delegated-main:${standardsRoot}:`]);

  const lockResult = verifyActionsLockScript.verifyActionsLock({
    repoRoot: "/repo",
    standardsRoot,
  });
  assert.equal(lockResult.checkedWorkflows, 3);
  assert.deepEqual(lockResult.lockfile, { delegated: true });

  const cliRun = runNode(path.join(__dirname, "verify-actions-lock.cjs"), [], {
    INPUT_ROOT: "/repo",
    STANDARDS_DIR: standardsRoot,
  });
  assert.equal(cliRun.status, 0, cliRun.stdout + cliRun.stderr);
  assert.equal(cliRun.stdout.trim(), "delegated-lock:/repo");
});

const realStandardsRoot = (process.env.REAL_STANDARDS_ROOT || "").trim();

test("real standards checkout runs both actions end-to-end with PATH cleared", {
  skip: realStandardsRoot === "" ? "REAL_STANDARDS_ROOT is not set" : false,
}, () => {
  const runnerRolesRun = runNode(RUNNER_ROLES_ACTION, [], {
    INPUT_ROOT: REPO_ROOT,
    INPUT_VISIBILITY: "public",
    "INPUT_STANDARDS-ROOT": realStandardsRoot,
  });
  assert.equal(runnerRolesRun.status, 0, runnerRolesRun.stdout + runnerRolesRun.stderr);
  assert.match(runnerRolesRun.stdout, /^runner-roles: 0 finding\(s\) in \d+ workflow\(s\)\.$/mu);

  const privateMissingVarsRun = runNode(RUNNER_ROLES_ACTION, [], {
    INPUT_ROOT: REPO_ROOT,
    INPUT_VISIBILITY: "private",
    "INPUT_STANDARDS-ROOT": realStandardsRoot,
  });
  assert.equal(
    privateMissingVarsRun.status,
    1,
    privateMissingVarsRun.stdout + privateMissingVarsRun.stderr,
  );
  assert.match(
    privateMissingVarsRun.stdout,
    /^::error title=runner-roles::The variable RUNNER_ROLE_LIGHT is missing/mu,
  );

  const actionsLockRun = runNode(ACTIONS_LOCK_ACTION, [], {
    INPUT_ROOT: REPO_ROOT,
    "INPUT_REQUIRE-ALL-WORKFLOWS": "true",
    "INPUT_ALLOW-LOCAL-ACTIONS": "false",
    "INPUT_REQUIRE-LOCKFILE": "true",
    "INPUT_STANDARDS-ROOT": realStandardsRoot,
  });
  assert.equal(actionsLockRun.status, 0, actionsLockRun.stdout + actionsLockRun.stderr);
  assert.match(actionsLockRun.stdout, /^actions\.lock verified: \d+ onboarded workflow\(s\)/mu);
});
