"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const PARAMETERS = [
  "require",
  "__original_require__",
  "github",
  "octokit",
  "getOctokit",
  "context",
  "core",
  "exec",
  "glob",
  "io",
];
const GITHUB_SCRIPT = /^actions\/github-script@/u;
const EXPRESSION = /\$\{\{[\s\S]*?\}\}/gu;

const githubDir = path.join(__dirname, "..");
const repoRoot = path.join(githubDir, "..");

function yamlFiles(dir, nameFilter) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && nameFilter(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function walkActionFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkActionFiles(fullPath));
    } else if (/^action\.ya?ml$/u.test(entry.name)) {
      found.push(fullPath);
    }
  }
  return found.sort();
}

function sourceFiles() {
  const actionFiles = walkActionFiles(path.join(githubDir, "actions"));
  return [
    ...yamlFiles(path.join(githubDir, "workflows"), (name) =>
      /\.ya?ml$/u.test(name),
    ),
    ...actionFiles,
  ];
}

function flattenSteps(steps) {
  if (!Array.isArray(steps)) return [];
  const flat = [];
  for (const step of steps) {
    if (Array.isArray(step?.parallel)) {
      flat.push(...flattenSteps(step.parallel));
    } else {
      flat.push(step);
    }
  }
  return flat;
}

function stepsOf(document) {
  const lists = Object.entries(document?.jobs ?? {}).map(([id, job]) => [
    `${id}: `,
    job?.steps,
  ]);
  lists.push(["", document?.runs?.steps]);
  return lists.flatMap(([prefix, steps]) =>
    flattenSteps(steps).map((step) => ({ prefix, step })),
  );
}

const cases = [];
for (const file of sourceFiles()) {
  const relative = path.relative(repoRoot, file).split(path.sep).join("/");
  let document;
  try {
    document = parseWorkflow(fs.readFileSync(file, "utf8"));
  } catch (error) {
    cases.push({ name: `${relative}: parses`, error });
    continue;
  }
  let position = 0;
  for (const { prefix, step } of stepsOf(document)) {
    position += 1;
    if (!GITHUB_SCRIPT.test(String(step?.uses ?? ""))) continue;
    cases.push({
      name: `${relative}: ${prefix}${step.name ?? `step ${position}`}`,
      body: step.with?.script,
    });
  }
}

test("the scan finds github-script steps", () => {
  assert.ok(
    cases.some((entry) => entry.body !== undefined),
    "no actions/github-script step found",
  );
});

test("a body redeclaring any injected name fails to compile", () => {
  for (const name of PARAMETERS) {
    assert.throws(
      () => new AsyncFunction(...PARAMETERS, `const ${name} = 1;`),
      SyntaxError,
      name,
    );
  }
});

for (const entry of cases) {
  test(`${entry.name} compiles as a github-script body`, () => {
    if (entry.error) throw entry.error;
    assert.equal(
      typeof entry.body,
      "string",
      "a github-script step needs a string with.script",
    );
    const body = entry.body.replace(EXPRESSION, "");
    assert.doesNotThrow(() => new AsyncFunction(...PARAMETERS, body));
  });
}
