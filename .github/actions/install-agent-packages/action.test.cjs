"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("#scripts/actions-expression.cjs");
const { parseWorkflow } = require("#scripts/workflow-yaml");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const readYaml = (file) => parseWorkflow(read(file));

const SETUP_DOTNET_OFFLINE_RETRY_SECONDS = 371;

test("an agent that edits or runs spec-verify gets locked packages after the bubblewrap probe and before it starts", () => {
  const { steps } = readYaml("../../workflows/_execute-agent.yml").jobs["run-agent"];
  const at = steps.findIndex(({ uses }) => uses?.endsWith("/install-agent-packages"));
  const probeAt = steps.findIndex(({ name }) => name?.startsWith("Verify bubblewrap"));
  const step = steps[at];
  assert.ok(probeAt !== -1 && probeAt < at);
  assert.equal(steps[at + 1].with.part, "git-hooks");
  assert.equal(steps[at + 2].id, "adapter");
  assert.equal(step.env, undefined);
  const runsFor = (exportPatch, stage = "work-implementation") =>
    evaluate(step.if, {
      inputs: { stage },
      steps: { opts: { outputs: { "export-patch": exportPatch } } },
    });
  assert.equal(runsFor("true", "work-implementation"), true);
  assert.equal(runsFor("false", "spec-verify"), true);
  assert.equal(runsFor("false", "code-review"), false);
  const goesOnFor = (stage, options = {}) =>
    evaluate(step["continue-on-error"], {
      inputs: { stage },
      github: { sha: "base" },
      steps: {
        opts: { outputs: { "prior-patch-artifact": "", "checkout-ref": "base", ...options } },
      },
    });
  assert.equal(goesOnFor("pull-request-unblocking"), true);
  assert.equal(goesOnFor("work-implementation"), false);
  assert.equal(goesOnFor("work-implementation", { "checkout-ref": "unfinished" }), true);
  assert.equal(goesOnFor("work-implementation", { "prior-patch-artifact": "patch" }), true);
  assert.equal(goesOnFor("spec-verify", { "checkout-ref": "head" }), false);
  const limits = ["npm.sh", "nuget.sh", "python.sh", "go.sh"].map((file) =>
    Number(/^limit=(\d+)$/mu.exec(read(file))[1]),
  );
  const longest = limits.reduce((sum, limit) => sum + limit, SETUP_DOTNET_OFFLINE_RETRY_SECONDS);
  assert.ok(step["timeout-minutes"] * 60 > longest, `the parts can take ${longest} seconds`);
});

test("the NuGet script gets the SDK version, and an SDK that is there is used", () => {
  const { steps } = readYaml("action.yml").runs;
  const setup = steps.find(({ uses }) => uses?.startsWith("actions/setup-dotnet@"));
  const nuget = steps.find(({ run }) => run?.includes("/nuget.sh"));
  assert.equal(setup.name, "Set up .NET");
  assert.deepEqual(setup.with, { "check-latest": false, "skip-lts-prepass": true });
  assert.deepEqual(nuget.env, {
    DOTNET_SDK_VERSION: `\${{ steps.${setup.id}.outputs.dotnet-version }}`,
  });
});

test("each package manager runs only for its own root or nested lockfile, also after another one failed", () => {
  const { steps } = readYaml("action.yml").runs;
  const conditionOf = (part) =>
    steps.find(({ run, uses }) => (run ?? uses).includes(part)).if.replace(/^\$\{\{ | \}\}$/gu, "");
  assert.equal(conditionOf("/npm.sh"), "hashFiles('**/package-lock.json') != ''");
  for (const part of ["actions/setup-dotnet@", "/nuget.sh"]) {
    assert.equal(conditionOf(part), "!cancelled() && hashFiles('global.json') != ''");
  }
  for (const part of ["setup-uv", "/python.sh"]) {
    assert.equal(conditionOf(part), "!cancelled() && hashFiles('**/uv.lock') != ''");
  }
  for (const part of ["actions/setup-go@", "/go.sh"]) {
    assert.equal(conditionOf(part), "!cancelled() && hashFiles('**/go.sum') != ''");
  }
  const setupGo = steps.find(({ uses }) => uses?.startsWith("actions/setup-go@"));
  assert.equal(setupGo.with.cache, false);
  assert.match(String(setupGo.with["go-version"]), /^\d+\.\d+\.\d+$/u);
});

test("a Python project without a uv lock gets the Python that it declares", () => {
  const { steps } = readYaml("action.yml").runs;
  const setup = steps.find(({ uses }) => uses?.startsWith("actions/setup-python@"));
  assert.deepEqual(setup?.with, { "python-version-file": "pyproject.toml" });
  assert.match(setup.if, /hashFiles\('pyproject\.toml'\) != ''/u);
  assert.match(setup.if, /hashFiles\('\*\*\/uv\.lock'\) == ''/u);
});
