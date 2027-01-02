"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const { test } = require("node:test");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const read = (file) => fs.readFileSync(path.join(repositoryRoot, file), "utf8");
const isInRepository = (target) =>
  fs.existsSync(path.join(repositoryRoot, target)) && !target.startsWith("..");

const gate = ".github/workflows/_ci.yml";
const { jobs } = parseWorkflow(read(gate));
const jobFilters = jobs["detect-changes"].steps.find(({ id }) => id === "detect").with.filters;
const checkFilters = jobs["pr-run-checks"].with.filters;
const defaultCheckFilters = read(".github/actions/detect-changes/default-filters.txt");

const namesGroup =
  (group) =>
  ({ if: condition }) =>
    String(condition).includes(`',${group},'`);

const gatedSteps = [
  {
    groups: ["go"],
    filters: [jobFilters],
    workflow: ".github/workflows/pr-run-checks-go.yml",
    isGated: () => true,
  },
  {
    groups: ["dotnet"],
    filters: [jobFilters],
    workflow: ".github/workflows/_pr-test-contracts.yml",
    isGated: namesGroup("dotnet"),
  },
  {
    groups: ["lua"],
    filters: [jobFilters],
    workflow: ".github/workflows/_pr-test-contracts.yml",
    isGated: (step) => JSON.stringify(step).includes(".github/actions/check-lua"),
  },
  ...["workflow-call-surface", "caller-settings"].map((group) => ({
    groups: [group, "selector-contract"],
    filters: [jobFilters],
    workflow: ".github/workflows/_pr-test-contracts.yml",
    isGated: namesGroup(group),
    filesUsedBy: filesImportedIn,
  })),
  ...["markdown", "psscriptanalyzer"].flatMap((group) =>
    [".github/workflows/_run-repo-code-checks.yml", ".github/workflows/_run-checks-single.yml"].map(
      (workflow) => ({
        groups: [group],
        filters: [checkFilters, defaultCheckFilters],
        workflow,
        isGated: namesGroup(group),
      }),
    ),
  ),
  {
    groups: ["knip", "osv-scanner", "ruff"],
    filters: [checkFilters, defaultCheckFilters],
    workflow: ".github/workflows/run-checks.yml",
    isGated: ({ uses }) => uses === "$/.github/actions/check-static-analysis",
  },
];

function patternsOf(group, filters) {
  const block = filters.split(/^(?=\S)/mu).find((text) => text.startsWith(`${group}:\n`));
  return block?.slice(block.indexOf("\n") + 1) ?? "";
}

function detectChanges(changedFile, filters, eventName = "pull_request") {
  const directory = makeTemporaryDirectory("filter-group-files-");
  const list = path.join(directory, "files");
  const output = path.join(directory, "output");
  fs.writeFileSync(list, `${changedFile}\n`);
  execFileSync("bash", [path.join(repositoryRoot, ".github/actions/detect-changes/match.sh")], {
    env: {
      PATH: process.env.PATH,
      EVENT_NAME: eventName,
      FILTERS: filters,
      FILES_LIST_PATH: list,
      GITHUB_OUTPUT: output,
    },
  });
  return Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => line.split(/=(.*)/u, 2)),
  );
}

function groupsSkippedBy(changedFile, { groups, filters }) {
  const groupFilters = groups
    .flatMap((group) => [`${group}:`, ...filters.map((text) => patternsOf(group, text))])
    .join("\n");
  const started = JSON.parse(detectChanges(changedFile, groupFilters).results);
  return groups.filter((group) => started[group] !== "true");
}

const filesUnder = (target) =>
  execFileSync("git", ["-C", repositoryRoot, "ls-files", "-z", target], { encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && !/\.test\.\w+$/u.test(file));

function filesNamedIn(text, directory) {
  const fromRoot = text.matchAll(/\.github\/[\w./-]*\w/gu);
  const fromDirectory = text.matchAll(/(?:\.\.\/)+[\w./-]*\w/gu);
  return [
    ...[...fromRoot].map(([target]) => target),
    ...[...fromDirectory].map(([target]) => path.join(directory, target)),
  ]
    .filter(isInRepository)
    .flatMap(filesUnder);
}

function resolvePackageImport(name, directory) {
  const { resolve } = createRequire(path.join(repositoryRoot, directory, "importer.js"));
  return path.relative(repositoryRoot, resolve(name));
}

function filesImportedIn(text, directory) {
  const imports = text.matchAll(
    /(?:\bfrom|\brequire\(|\bimport\(?)\s*["']((?:\.{1,2}\/|#)[^"']+)["']/gu,
  );
  return [...imports]
    .map(([, target]) =>
      target.startsWith("#")
        ? resolvePackageImport(target, directory)
        : path.join(directory, target),
    )
    .filter(isInRepository)
    .flatMap(filesUnder);
}

function filesBehind({ workflow, isGated, filesUsedBy = filesNamedIn }) {
  const files = new Set(
    Object.values(parseWorkflow(read(workflow)).jobs)
      .flatMap(({ steps }) => flattenSteps(steps))
      .filter(isGated)
      .flatMap((step) => filesNamedIn(JSON.stringify(step), ".")),
  );
  for (const file of files) {
    for (const named of filesUsedBy(read(file), path.dirname(file))) {
      files.add(named);
    }
  }
  return [gate, workflow, ...files];
}

for (const gated of gatedSteps) {
  const names = gated.groups.join(", ");
  test(`a change to any file the ${names} steps use starts them`, () => {
    const files = filesBehind(gated);
    assert.ok(files.length > 2, `no gated step in ${gated.workflow}`);
    assert.deepEqual(
      files.flatMap((file) => groupsSkippedBy(file, gated).map((group) => `${group}: ${file}`)),
      [],
      `A change to these files skips the steps that use them. Fix: add each file, or its folder, to the group named before it, under \`filters\` in ${gate}. Not a fix: leaving a file out of this test.`,
    );
  });
}

for (const group of ["go", "dotnet", "lua", "psscriptanalyzer"]) {
  test(`a change to a file the ${group} steps do not use skips them`, () => {
    const gated = gatedSteps.find(({ groups }) => groups.includes(group));
    for (const file of ["README.md", ".github/actions/typos/run.sh"]) {
      assert.deepEqual(groupsSkippedBy(file, gated), [group], file);
    }
  });
}

test("a change to a library the zizmor action loads starts the audit of the public callers", () => {
  const action = ".github/actions/zizmor";
  const jqModules = read(`${action}/annotations.jq`)
    .matchAll(/^include\s"([^"]+)" \{"search": "([^"]+)"\};$/gmu)
    .map(([, name, folder]) => path.join(action, folder, `${name}.jq`))
    .toArray();
  const sourced = read(`${action}/run.sh`)
    .matchAll(/^# shellcheck source=(\S+)$/gmu)
    .map(([, file]) => path.join(action, file))
    .toArray();
  assert.ok(jqModules.length > 0 && sourced.length > 0);
  const gated = { groups: ["zizmor-fleet"], filters: [jobFilters] };
  assert.deepEqual(
    [...jqModules, ...sourced].filter((file) => groupsSkippedBy(file, gated).length > 0),
    [],
    `A change to these files skips the audit of the public callers. Fix: add each file to the zizmor-fleet group under \`filters\` in ${gate}. Not a fix: leaving a file out of this test.`,
  );
});

test("a change to a file the settings resolver imports starts the audit of the public callers", () => {
  const resolver = ".github/actions/resolve-run-checks-options";
  const files = new Set(filesUnder(resolver).filter((file) => file.endsWith(".ts")));
  for (const file of files) {
    for (const imported of filesImportedIn(read(file), path.dirname(file))) {
      files.add(imported);
    }
  }
  const external = [...files].filter((file) => !file.startsWith(`${resolver}/`));
  assert.ok(external.length > 0);
  const gated = { groups: ["zizmor-fleet"], filters: [jobFilters] };
  assert.deepEqual(
    external.filter((file) => groupsSkippedBy(file, gated).length > 0),
    [],
    `A change to these files skips the audit of the public callers. Fix: add each file to the zizmor-fleet group under \`filters\` in ${gate}. Not a fix: leaving a file out of this test.`,
  );
});

test("a Lua file in any folder starts the contract tests", () => {
  const { "scope-outputs": scopeOutputs } = JSON.parse(
    parseWorkflow(read(".github/workflows/pr-require-checks.yml")).jobs["ci-status"].steps.find(
      ({ id }) => id === "report",
    ).with["options-json"],
  );
  for (const [file, starts] of [
    ["scripts/host.lua", true],
    ["LICENSE", false],
  ]) {
    const outputs = detectChanges(file, jobFilters);
    const needs = { ci: { outputs }, "detect-changes": { outputs } };
    for (const condition of [jobs["test-contracts"].if, scopeOutputs["test-contracts"]]) {
      assert.equal(evaluate(condition, { needs }), starts, `${file}: ${condition}`);
    }
  }
});

const contractsWorkflow = ".github/workflows/_pr-test-contracts.yml";
for (const { script, group, usedFile, inQueue } of [
  {
    script: ".github/actions/repin-actions-lock/advance-live.test.sh",
    group: "repin-actions-lock",
    usedFile: ".github/actions/repin-actions-lock/relock.sh",
    inQueue: false,
  },
  {
    script: ".github/actions/zizmor/fleet-check.sh",
    group: "zizmor-fleet",
    usedFile: ".github/actions/zizmor/run.sh",
    inQueue: true,
  },
  {
    script: ".github/scripts/check-caller-settings.ts",
    group: "caller-settings",
    usedFile: "schemas/v1/automation.schema.json",
    inQueue: true,
  },
]) {
  test(`${path.basename(script)} runs for a changed file it uses and every day, ${inQueue ? "also" : "not"} in the merge queue`, () => {
    const parsedContractsJobs = Object.values(parseWorkflow(read(contractsWorkflow)).jobs);
    const match = parsedContractsJobs
      .map((job) => ({
        job,
        step: flattenSteps(job.steps ?? []).find(({ run }) => run?.includes(script)),
      }))
      .find(({ step }) => Boolean(step));
    const contractsJob = match?.job;
    const liveStep = match?.step;
    assert.ok(
      liveStep,
      `No step of ${contractsWorkflow} runs ${script}. Fix: add a step whose \`run\` starts it. Not a fix: removing this test.`,
    );
    for (const [eventName, changedFile, runs] of [
      ["pull_request", usedFile, true],
      ["pull_request", contractsWorkflow, true],
      ["pull_request", ".github/actions/typos/run.sh", false],
      ["schedule", "", true],
      ["merge_group", usedFile, inQueue],
    ]) {
      const outputs = detectChanges(changedFile, jobFilters, eventName);
      const contexts = {
        github: { event_name: eventName },
        inputs: outputs,
        needs: { "detect-changes": { outputs } },
      };
      const isStarted = [jobs["test-contracts"], contractsJob, liveStep].every(
        ({ if: condition = "true" }) => evaluate(condition, contexts),
      );
      assert.equal(
        isStarted,
        runs,
        `${contractsWorkflow} ${runs ? "skips" : "runs"} ${script} on ${eventName} with the changed file "${changedFile}". It must run when a file it uses changes and in the scheduled run. In the merge queue only a check that protects the callers may run, not one that reads moving tags. Fix: correct the \`if\` of the step that runs it, the \`if\` of the test-contracts job in that file or in ${gate}, or the ${group} group in ${gate}. Not a fix: changing this table or removing the step.`,
      );
    }
  });
}
