"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { evaluate } = require("../../scripts/actions-expression.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const {
  inputs,
  runs: { steps },
} = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"));
const defaults = Object.fromEntries(
  Object.entries(inputs).map(([name, input]) => [name, String(input.default)]),
);

function stepsThatRun(found, given = {}) {
  const outputs = {
    scripts: { outputs: { found } },
    "shellcheck-local": { outputs: {} },
    "shellcheck-cache": { outputs: {} },
  };
  if (found === "true" || given["install-only"] === "true") {
    outputs["shellcheck-local"].outputs = {
      "should-restore": "true",
      "should-save": "true",
    };
  }
  return steps
    .filter(
      (step) =>
        step.if === undefined ||
        evaluate(step.if, {
          inputs: { ...defaults, ...given },
          steps: outputs,
        }),
    )
    .map(({ name }) => name);
}

test("a repository without shell scripts never prepares ShellCheck", () => {
  assert.deepEqual(stepsThatRun(""), ["Look for shell scripts"]);
});

test("a repository with shell scripts restores, installs, saves and runs ShellCheck", () => {
  assert.deepEqual(stepsThatRun("true"), [
    "Look for shell scripts",
    "Check local ShellCheck release asset",
    "Restore ShellCheck release asset",
    "Install ShellCheck",
    "Save ShellCheck release asset",
    "Run ShellCheck",
  ]);
});

test("install-only restores, installs and saves ShellCheck without looking for scripts", () => {
  assert.deepEqual(
    stepsThatRun("", {
      "install-only": "true",
      "options-json": '{"severity":"error"}',
    }),
    [
      "Check local ShellCheck release asset",
      "Restore ShellCheck release asset",
      "Install ShellCheck",
      "Save ShellCheck release asset",
    ],
  );
});

function writeExecutable(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ["#!/usr/bin/env bash", ...lines, ""].join("\n"), {
    mode: 0o755,
  });
}

function fixtureWithBadScript(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shellcheck-action-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const member = `shellcheck-v${defaults.version}/shellcheck`;
  const release = path.join(root, "release.tar.gz");
  const repository = path.join(root, "repository");
  const mocks = path.join(root, "mocks");
  writeExecutable(path.join(root, member), [
    `[[ $1 == --version ]] && echo "version: ${defaults.version}" && exit 0`,
    "echo SC2086",
    "exit 1",
  ]);
  execFileSync("tar", ["-czf", release, "-C", root, member]);
  writeExecutable(path.join(mocks, "curl"), [
    `[[ "\${!#}" == *"/v${defaults.version}/shellcheck-v${defaults.version}.linux.x86_64.tar.gz" ]] || exit 22`,
    "while [[ $1 != --output ]]; do shift; done",
    `cp -- '${release}' "$2"`,
  ]);
  writeExecutable(path.join(repository, "bad.sh"), ["rm $1"]);
  fs.writeFileSync(path.join(repository, ".shellcheckrc"), "");
  execFileSync("git", ["init", "-q"], { cwd: repository });
  execFileSync("git", ["add", "."], { cwd: repository });
  const sha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(release))
    .digest("hex");
  return { root, repository, mocks, sha256 };
}

function runAction({ root, repository, mocks, sha256 }, given) {
  const runnerTemp = fs.mkdtempSync(path.join(root, "runner-"));
  const githubPath = path.join(runnerTemp, "github-path");
  const githubOutput = path.join(runnerTemp, "github-output");
  const outputs = Object.fromEntries(
    steps.filter(({ id }) => id).map(({ id }) => [id, { outputs: {} }]),
  );
  const contexts = {
    github: { event: {} },
    inputs: { ...defaults, sha256, ...given },
    steps: outputs,
    env: { temp: runnerTemp },
  };
  const render = (text) =>
    String(text).replace(/\$\{\{.*?\}\}/gu, (expression) =>
      String(
        evaluate(expression.replace("runner.temp", "env.temp"), contexts) ?? "",
      ),
    );
  const base = {
    HOME: root,
    RUNNER_TEMP: runnerTemp,
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    GITHUB_ACTION_PATH: __dirname,
    GITHUB_PATH: githubPath,
    GITHUB_OUTPUT: githubOutput,
  };
  fs.writeFileSync(githubPath, "");
  const pathForNextStep = () =>
    [
      ...fs.readFileSync(githubPath, "utf8").split("\n").filter(Boolean),
      mocks,
      process.env.PATH,
    ].join(path.delimiter);
  const run = (script, env = {}) =>
    spawnSync("bash", ["-c", script], {
      cwd: repository,
      encoding: "utf8",
      env: { ...base, ...env, PATH: pathForNextStep() },
    });

  for (const step of steps) {
    if (!step.run || (step.if && !evaluate(step.if, contexts))) continue;
    fs.writeFileSync(githubOutput, "");
    const result = run(
      step.run,
      Object.fromEntries(
        Object.entries(step.env ?? {}).map(([name, value]) => [
          name,
          render(value ?? ""),
        ]),
      ),
    );
    if (result.status !== 0) {
      return { failed: step.name, output: result.stdout + result.stderr };
    }
    if (step.id) {
      outputs[step.id].outputs = Object.fromEntries(
        fs
          .readFileSync(githubOutput, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("=")),
      );
    }
  }
  return {
    next: run("shellcheck --version && command -v shellcheck"),
    runnerTemp,
  };
}

test("install-only passes over a bad script and leaves the pinned ShellCheck on PATH", (t) => {
  const fixture = fixtureWithBadScript(t);

  const linted = runAction(fixture, {});
  assert.equal(linted.failed, "Run ShellCheck", linted.output);
  assert.match(linted.output, /SC2086/u);

  const installed = runAction(fixture, { "install-only": "true" });
  assert.equal(installed.failed, undefined, installed.output);
  assert.equal(
    installed.next.stdout,
    `version: ${defaults.version}\n${installed.runnerTemp}/ci-workflows/bin/shellcheck\n`,
  );
});

test("the search looks for the same scripts as the run", () => {
  const settingsOf = (name) => steps.find((step) => step.name === name).env;
  const search = settingsOf("Look for shell scripts");
  const run = settingsOf("Run ShellCheck");
  assert.deepEqual(
    Object.keys(run)
      .filter((name) => run[name] !== search[name])
      .sort(),
    ["BASE_SETTINGS", "BASE_SHA", "EVENT_NAME", "FIND_ONLY", "GH_TOKEN"],
  );
  assert.equal(search.FIND_ONLY, "true");
  assert.equal(run.FIND_ONLY, "false");
});
