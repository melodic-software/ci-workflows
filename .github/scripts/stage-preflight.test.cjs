"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const ACTION = path.join(__dirname, "../actions/setup-agent-runner");
const SCRIPT = "stage-preflight.sh";
const INSTALLER = "pr-require-checks/check-contract/install-gh-preflight.sh";

const WORKING_INSTALLER = `mkdir -p "$RUNNER_TEMP/ci-workflows/bin"
printf '#!/bin/sh\\necho "$GH_PREFLIGHT_PROVIDERS $*"\\n' >"$RUNNER_TEMP/ci-workflows/bin/gh-preflight"
`;

function runSetup(exportPatch, installerText = WORKING_INSTALLER) {
  const root = makeTemporaryDirectory("agent-preflight-");
  const script = path.join(root, "setup-agent-runner", SCRIPT);
  const installer = path.join(root, INSTALLER);
  fs.mkdirSync(path.dirname(script));
  fs.mkdirSync(path.dirname(installer), { recursive: true });
  fs.copyFileSync(path.join(ACTION, SCRIPT), script);
  fs.writeFileSync(installer, installerText);
  fs.writeFileSync(path.join(root, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const pathFile = path.join(root, "github-path");
  const tools = path.join(root, "tools");
  const setup = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${root}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_PATH: pathFile,
      PREFLIGHT_TOOLS_DIR: tools,
      PREFLIGHT_TIME_LIMIT: "3",
      OPTIONS_JSON: JSON.stringify({ "export-patch": exportPatch }),
    },
  });
  return { pathFile, setup, tools };
}

function setUp(exportPatch) {
  const { pathFile, setup, tools } = runSetup(exportPatch);
  assert.equal(setup.status, 0, setup.stderr);
  return { pathFile, tools };
}

test("gh-preflight takes its rules from the standards checkout of the agent", () => {
  const { pathFile, tools } = setUp("true");
  assert.equal(fs.readFileSync(pathFile, "utf8"), `${tools}/bin\n`);

  const agent = spawnSync("gh-preflight", ["check", "--changed"], {
    encoding: "utf8",
    env: { PATH: `${tools}/bin:${process.env.PATH}`, STANDARDS_DIR: "/the/standards" },
  });
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(
    agent.stdout,
    "/the/standards/components/preflight-providers/manifest.json check --changed\n",
  );
});

test("a download that hangs is stopped and leaves no command behind", () => {
  const { pathFile, setup } = runSetup("true", "sleep 20\n");
  assert.equal(setup.status, 124);
  assert.equal(fs.existsSync(pathFile), false);
});

test("a stage that exports no patch gets no command", () => {
  assert.equal(fs.existsSync(setUp("false").pathFile), false);
});

test("the agent setup gives the script its options and no token", () => {
  const action = fs.readFileSync(path.join(ACTION, "action.yml"), "utf8");
  const step = action.split(/^ {4}- name: /mu).find((text) => text.includes(SCRIPT));
  assert.match(step, /OPTIONS_JSON: \$\{\{ inputs\.options-json \}\}/u);
  assert.match(step, /continue-on-error: true/u);
  assert.doesNotMatch(step, /token|secrets\./iu);
});

const COMMAND = 'gh-preflight check --changed --base "$(git rev-parse HEAD)"';
const PROMPTS = [
  "ad-hoc/ad-hoc.md",
  "code-simplification/simplify.md",
  "code-tidying/tidy.md",
  "pull-request-unblocking/unblock-fix.md",
  "work-implementation/implement.md",
];

for (const prompt of PROMPTS) {
  test(`${prompt} names the command once and what to do with its result`, () => {
    const file = path.join(__dirname, "../../packages/automation-core/src/capabilities", prompt);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.split("gh-preflight check").length, 2);
    const line = text.split("\n").find((entry) => entry.includes(COMMAND));
    assert.match(line, /repair every finding/u);
    assert.match(line, /as not run, never as passed/u);
  });
}
