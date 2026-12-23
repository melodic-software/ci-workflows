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

function project({ requiresPython, targetVersion }) {
  const cwd = temporaryDirectories.makeTemporaryDirectory("ruff-action-");
  const files = {
    "pyproject.toml": `[project]\nname = "demo"\nversion = "0"\nrequires-python = "${requiresPython}"\n`,
    "ruff.toml": `${targetVersion ? `target-version = "${targetVersion}"\n` : ""}[lint]\nselect = ["UP"]\n`,
    "app.py":
      "import datetime as dt\n\nprint(dt.datetime.now(dt.timezone.utc))\n",
  };
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(cwd, name), content);
  }
  return cwd;
}

function flagsUp017(cwd, command, args) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      CONFIG: "ruff.toml",
      VERSION,
      RUFF_NO_CACHE: "true",
    },
  });
  const flagged = UP017.test(stdout);
  assert.equal(status, flagged ? 1 : 0, `${stdout}${stderr}`);
  return flagged;
}

for (const { requiresPython, targetVersion, flagged } of [
  { requiresPython: ">=3.10", flagged: false },
  { requiresPython: ">=3.11", flagged: true },
  { requiresPython: ">=3.10", targetVersion: "py312", flagged: true },
  { requiresPython: ">=3.11", targetVersion: "py310", flagged: false },
]) {
  test(`UP017 agrees with config discovery for ${requiresPython} and target-version ${targetVersion ?? "unset"}`, () => {
    const cwd = project({ requiresPython, targetVersion });
    const discovery = ["check", "app.py"];
    assert.equal(
      flagsUp017(cwd, "uvx", [`ruff@${VERSION}`, ...discovery]),
      flagged,
    );
    assert.equal(
      flagsUp017(cwd, "bash", [path.join(ACTION, "run.sh")]),
      flagged,
    );
  });
}
