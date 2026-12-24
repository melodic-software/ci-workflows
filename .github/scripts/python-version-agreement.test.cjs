"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow, parseWorkflowDocument } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");
const POLICY_FILE = ".github/version-bump/policy.yaml";

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

const VERSION_NAMED_ELSEWHERE = /^\$\{\{\s*(?:inputs|matrix)\.[\w-]+\s*\}\}$/u;

function readVersions(value) {
  if (Array.isArray(value)) return value.flatMap(readVersions);
  const version = value !== null && typeof value === "object" ? value.default : value;
  return version === undefined || VERSION_NAMED_ELSEWHERE.test(version) ? [] : [String(version)];
}

function findPythonVersions(node) {
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === "python-version" ? readVersions(value) : findPythonVersions(value),
  );
}

function listPythonPins() {
  return execFileSync(
    "git",
    ["ls-files", "--", ".github/actions/**/action.yml", ".github/workflows/*.yml"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .flatMap((file) =>
      findPythonVersions(parseWorkflowDocument(read(file))).map((version) => ({ file, version })),
    );
}

const pins = listPythonPins();
const expression = (body) => `\${{ ${body} }}`;

for (const { form, yaml, versions } of [
  { form: "a plain value", yaml: "python-version: '3.13.1'", versions: ["3.13.1"] },
  { form: "an input default", yaml: "python-version: {default: '3.13.1'}", versions: ["3.13.1"] },
  {
    form: "a matrix list",
    yaml: "matrix: {python-version: ['3.13.1', '3.14.10']}",
    versions: ["3.13.1", "3.14.10"],
  },
  {
    form: "a literal in an expression",
    yaml: `python-version: ${expression("inputs.python-version || '3.13.1'")}`,
    versions: [expression("inputs.python-version || '3.13.1'")],
  },
  {
    form: "an input",
    yaml: `python-version: ${expression("inputs.python-version")}`,
    versions: [],
  },
  {
    form: "a matrix value",
    yaml: `python-version: ${expression("matrix.python-version")}`,
    versions: [],
  },
]) {
  test(`the search for Python versions reads ${form}`, () => {
    assert.deepEqual(findPythonVersions(parseWorkflowDocument(yaml)), versions);
  });
}

test("every action and workflow names the same exact Python patch release", () => {
  assert.ok(pins.length > 0, "no python-version found in any action or workflow");
  const listed = pins.map(({ file, version }) => `${file}: ${version}`).join("\n");
  assert.ok(
    pins.every(({ version }) => /^\d+\.\d+\.\d+$/u.test(version)) &&
      new Set(pins.map(({ version }) => version)).size === 1,
    `python-version must be one exact patch release everywhere:\n${listed}\nFix: set the newest of these releases in each file. Not a fix: leaving a file out of this search, or a version range.`,
  );
});

test("the version bump updates every file that names a Python version", () => {
  const bumped = new Set(
    Object.values(parseWorkflow(read(POLICY_FILE)).tools)
      .filter(({ group }) => group === "python")
      .map(({ file }) => file),
  );
  const missed = pins.map(({ file }) => file).filter((file) => !bumped.has(file));
  assert.deepEqual(
    missed,
    [],
    `${POLICY_FILE} has no entry in group python for: ${missed.join(", ")}\nFix: add one, as python-check-static-analysis does. Not a fix: leaving the file out of this search.`,
  );
});

test("Pyright checks the fixture for the Python release that CI runs", () => {
  const { pythonVersion } = JSON.parse(read("fixtures/python/good/pyrightconfig.json"));
  assert.equal(
    pythonVersion,
    pins[0].version.split(".").slice(0, 2).join("."),
    "fixtures/python/good/pyrightconfig.json: set pythonVersion to the major.minor of the python-version in the actions",
  );
});
