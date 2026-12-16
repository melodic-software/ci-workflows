"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const { tools } = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "..", "version-bump", "policy.yaml"),
    "utf8",
  ),
);

const users = fs
  .readdirSync(ACTIONS_DIR)
  .map((name) => path.join(ACTIONS_DIR, name, "action.yml"))
  .filter(
    (file) =>
      fs.existsSync(file) &&
      fs.readFileSync(file, "utf8").includes("uses: astral-sh/setup-uv@"),
  );

test("every composite action that sets up uv pins its version and checksum", () => {
  assert.deepEqual(
    users.map((file) => path.basename(path.dirname(file))).sort(),
    ["check-jsonschema", "check-static-analysis", "pyright", "ruff"],
  );
  const pins = new Set();
  for (const file of users) {
    const name = path.basename(path.dirname(file));
    const action = parseWorkflow(fs.readFileSync(file, "utf8"));
    const steps = action.runs.steps.filter((step) =>
      String(step.uses ?? "").startsWith("astral-sh/setup-uv@"),
    );
    assert.equal(steps.length, 1, name);
    const [{ with: settings }] = steps;
    assert.match(String(settings.version), /^\d+\.\d+\.\d+$/u, name);
    const checksum =
      /^\$\{\{ runner\.os == 'Linux' && runner\.arch == 'X64' && '([0-9a-f]{64})' \|\| '' \}\}$/u.exec(
        String(settings.checksum),
      );
    assert.ok(checksum, `${name} pins the linux x64 checksum`);
    assert.equal(
      settings["require-checksums"],
      `\${{ runner.os == 'Linux' && runner.arch == 'X64' }}`,
      name,
    );
    pins.add(`${settings.version} ${checksum[1]}`);
    const entry = tools[`uv-${name}`];
    assert.equal(entry?.file, `.github/actions/${name}/action.yml`, name);
    assert.equal(entry.group, "uv", name);
  }
  assert.equal(pins.size, 1, "every action pins the same uv release");
});
