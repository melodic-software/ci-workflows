import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";

const ACTION = import.meta.dirname;
const VERSION = workflowYaml.parseWorkflow(
  fs.readFileSync(path.join(ACTION, "action.yml"), "utf8"),
).inputs.version.default;
const UP017 = /datetime-timezone-utc|UP017/u;

const APP =
  "import datetime as dt\n\nprint(dt.datetime.now(dt.timezone.utc))\n";

function pyproject(requiresPython) {
  return `[project]\nname = "demo"\nversion = "0"\nrequires-python = "${requiresPython}"\n`;
}

function project(files) {
  const cwd = temporaryDirectories.makeTemporaryDirectory("ruff-action-");
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return cwd;
}

function flagsUp017(cwd, config, command, args) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      CONFIG: config,
      VERSION,
      RUFF_NO_CACHE: "true",
    },
  });
  const flagged = UP017.test(stdout);
  assert.equal(status, flagged ? 1 : 0, `${stdout}${stderr}`);
  return flagged;
}

function assertActionAgreesWithDiscovery({ files, config, flagged }) {
  const cwd = project(files);
  assert.equal(
    flagsUp017(cwd, config, "uvx", [`ruff@${VERSION}`, "check", "."]),
    flagged,
  );
  assert.equal(
    flagsUp017(cwd, config, "bash", [path.join(ACTION, "run.sh")]),
    flagged,
  );
}

for (const { requiresPython, targetVersion, flagged } of [
  { requiresPython: ">=3.10", flagged: false },
  { requiresPython: ">=3.11", flagged: true },
  { requiresPython: ">=3.10", targetVersion: "py312", flagged: true },
  { requiresPython: ">=3.11", targetVersion: "py310", flagged: false },
]) {
  test(`UP017 agrees with config discovery for ${requiresPython} and target-version ${targetVersion ?? "unset"}`, () => {
    assertActionAgreesWithDiscovery({
      files: {
        "pyproject.toml": pyproject(requiresPython),
        "ruff.toml": `${targetVersion ? `target-version = "${targetVersion}"\n` : ""}[lint]\nselect = ["UP"]\n`,
        "app.py": APP,
      },
      config: "ruff.toml",
      flagged,
    });
  });
}

test("a missing config names the path, the fix and what is not a fix", () => {
  const { status, stdout } = spawnSync("bash", [path.join(ACTION, "run.sh")], {
    cwd: project({ "app.py": APP }),
    encoding: "utf8",
    env: { ...process.env, CONFIG: "config/ruff.toml", VERSION },
  });
  assert.equal(status, 2);
  assert.match(
    stdout,
    /^::error::ruff: config file not found: config\/ruff\.toml\. Fix: .+ Not a fix: /u,
  );
});

const SELECT_UP = '[tool.ruff.lint]\nselect = ["UP"]\n';
for (const { root, nested, flagged } of [
  { root: ">=3.10", nested: ">=3.12", flagged: true },
  { root: ">=3.12", nested: ">=3.10", flagged: false },
]) {
  for (const { config, extending } of [
    { config: "sub/pyproject.toml", extending: {} },
    {
      config: "sub/ruff.toml",
      extending: { "sub/ruff.toml": 'extend = "pyproject.toml"\n' },
    },
  ]) {
    test(`${config} keeps its own requires-python ${nested} over ${root} at the root`, () => {
      assertActionAgreesWithDiscovery({
        files: {
          "pyproject.toml": pyproject(root),
          "sub/pyproject.toml": pyproject(nested) + SELECT_UP,
          "sub/app.py": APP,
          ...extending,
        },
        config,
        flagged,
      });
    });
  }
}
