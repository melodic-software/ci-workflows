"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const ROOT = path.join(__dirname, "..", "..");
const COMPOSITE = ".github/actions/setup-uv/action.yml";

function yamlFiles(dir) {
  return fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return yamlFiles(rel);
      return /\.ya?ml$/u.test(entry.name) ? [rel] : [];
    });
}

test("only the setup-uv composite uses astral-sh/setup-uv", () => {
  const direct = [
    ...yamlFiles(".github/actions"),
    ...yamlFiles(".github/workflows"),
  ].filter((file) =>
    /^\s*(?:-\s+)?uses:\s*['"]?astral-sh\/setup-uv@/imu.test(
      fs.readFileSync(path.join(ROOT, file), "utf8"),
    ),
  );
  assert.deepEqual(direct, [COMPOSITE]);
});

test("the setup-uv composite pins the uv version and checksum", () => {
  const action = parseWorkflow(
    fs.readFileSync(path.join(ROOT, COMPOSITE), "utf8"),
  );
  assert.deepEqual(Object.keys(action.inputs), ["python-version"]);
  const steps = action.runs.steps.filter((step) =>
    String(step.uses ?? "").startsWith("astral-sh/setup-uv@"),
  );
  assert.equal(steps.length, 1);
  const [{ with: settings }] = steps;
  assert.match(String(settings.version), /^\d+\.\d+\.\d+$/u);
  assert.match(
    String(settings.checksum),
    /^\$\{\{ format\('\{0\}\/\{1\}', runner\.os, runner\.arch\) == 'Linux\/X64' && '[0-9a-f]{64}' \|\| \(format\('\{0\}\/\{1\}', runner\.os, runner\.arch\) == 'Linux\/ARM64' && '[0-9a-f]{64}' \|\| ''\) \}\}$/u,
  );
  assert.equal(
    settings["require-checksums"],
    `\${{ contains(',Linux/X64,Linux/ARM64,', format(',{0}/{1},', runner.os, runner.arch)) }}`,
  );
  assert.equal(String(settings["enable-cache"]), "false");
  assert.equal(settings["python-version"], `\${{ inputs.python-version }}`);
});

test("the uv pin has one version-bump policy entry, which reads the composite's pins", () => {
  const { tools } = parseWorkflow(
    fs.readFileSync(
      path.join(ROOT, ".github/version-bump/policy.yaml"),
      "utf8",
    ),
  );
  const uv = Object.entries(tools).filter(
    ([, entry]) => entry.source?.repo === "astral-sh/uv",
  );
  assert.deepEqual(
    uv.map(([name, entry]) => [name, entry.file]),
    [["uv", COMPOSITE]],
  );
  const lines = fs.readFileSync(path.join(ROOT, COMPOSITE), "utf8").split("\n");
  for (const pattern of [
    tools.uv.version.regex,
    tools.uv.fields[0].path.regex,
    tools.uv.fields[1].path.regex,
  ]) {
    assert.equal(
      lines.filter((line) => new RegExp(pattern, "u").test(line)).length,
      1,
      pattern,
    );
  }
});
