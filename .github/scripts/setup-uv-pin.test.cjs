"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const POLICY = fs.readFileSync(
  path.join(__dirname, "..", "version-bump", "policy.yaml"),
  "utf8",
);

const users = fs
  .readdirSync(ACTIONS_DIR)
  .map((name) => path.join(ACTIONS_DIR, name, "action.yml"))
  .filter(
    (file) =>
      fs.existsSync(file) &&
      fs.readFileSync(file, "utf8").includes("uses: astral-sh/setup-uv@"),
  );

test("every action that sets up uv pins its version and checksum", () => {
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
    assert.match(String(settings.checksum), /^[0-9a-f]{64}$/u, name);
    pins.add(`${settings.version} ${settings.checksum}`);
    const entry = POLICY.slice(POLICY.indexOf(`\n  uv-${name}:\n`));
    assert.match(
      entry,
      new RegExp(
        `^\\n  uv-${name}:\\n(?: {4}.*\\n)*? {4}file: \\.github/actions/${name}/action\\.yml\\n`,
        "u",
      ),
      `${name} uv pin is in the version-bump policy`,
    );
  }
  assert.equal(pins.size, 1, "every action pins the same uv release");
});
