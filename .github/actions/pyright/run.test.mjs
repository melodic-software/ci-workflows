import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import testAbilities from "../../scripts/test-abilities.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { writeFiles } from "../check-static-analysis/git-fixture.mjs";

const ACTION = import.meta.dirname;
const VERSION = workflowYaml.parseWorkflow(fs.readFileSync(path.join(ACTION, "action.yml"), "utf8"))
  .inputs.version.default;
const env = {
  ...process.env,
  CONFIG: "pyrightconfig.json",
  VERSION,
  PYRIGHT_PYTHON_FORCE_VERSION: VERSION,
  WARNINGS_AS_ERRORS: "true",
};
const runsPyright = spawnSync("uvx", [`pyright@${VERSION}`, "--version"], { env }).status === 0;

test(
  "the real Pyright fails on a planted type error and passes once it is corrected",
  testAbilities.needsAbility(`run uvx pyright@${VERSION}`, runsPyright),
  () => {
    const cwd = temporaryDirectories.makeTemporaryDirectory("pyright-action-");
    const check = (value) => {
      writeFiles(cwd, {
        "app.py": `count: int = ${value}\n`,
        "pyrightconfig.json": '{ "typeCheckingMode": "strict" }',
      });
      return spawnSync("bash", [path.join(ACTION, "run.sh")], { cwd, encoding: "utf8", env });
    };
    const planted = check('"one"');
    assert.equal(planted.status, 1, planted.stderr);
    assert.match(planted.stdout, /app\.py:1:14 - error: .*reportAssignmentType/su);
    const corrected = check("1");
    assert.equal(corrected.status, 0, `${corrected.stdout}${corrected.stderr}`);
  },
);
