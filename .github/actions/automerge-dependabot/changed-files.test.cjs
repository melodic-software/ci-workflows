"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { DEPENDENCY_FILES, fileRefusal } = require("./changed-files.cjs");
const { PACKAGE_ECOSYSTEMS, normalizePolicyEcosystem } = require("./gate.cjs");

const refusal = (ecosystem, ...names) =>
  fileRefusal({
    github: {
      rest: { pulls: { listFiles: "listFiles" } },
      paginate: async () =>
        names.map((filename) => ({ filename, status: "modified" })),
    },
    repo: { owner: "melodic-software", repo: "target" },
    pr: { number: 7, head: { ref: `dependabot/${ecosystem}/name-1.0.1` } },
  });

for (const [ecosystem, ...names] of [
  [
    "github_actions",
    ".github/workflows/ci.yml",
    ".github/workflows/actions.lock",
    ".github/actions/ruff/action.yml",
    "action.yaml",
  ],
  ["npm_and_yarn", "package.json", "plugins/a/server/package-lock.json"],
  ["pip", ".github/requirements-ci.txt", "tools/requirements.in"],
  ["uv", "pyproject.toml", "tools/a/uv.lock"],
  [
    "nuget",
    "Directory.Packages.props",
    "src/App/App.csproj",
    "src/App/packages.lock.json",
    ".config/dotnet-tools.json",
  ],
  ["dotnet_sdk", "global.json"],
  ["go_modules", "go.mod", "go.sum"],
  ["docker", "images/a/Dockerfile", "Dockerfile.cloud-parity"],
]) {
  test(`${ecosystem} may change its own dependency files`, async () => {
    assert.equal(await refusal(ecosystem, ...names), "");
  });
}

for (const [ecosystem, name] of [
  ["npm_and_yarn", ".github/workflows/ci.yml"],
  ["npm_and_yarn", ".npmrc"],
  ["npm_and_yarn", "src/package.json.cjs"],
  ["nuget", "nuget.config"],
  ["nuget", "src/App/Program.cs"],
  ["github_actions", ".github/actions/ruff/run.sh"],
  ["github_actions", "docs/action.yml.md"],
  ["cargo", "Cargo.toml"],
  ["constructor", "package.json"],
]) {
  test(`${ecosystem} may not change ${name}`, async () => {
    assert.match(await refusal(ecosystem, name), /does not do$/u);
  });
}

test("every ecosystem that can merge has its dependency files", () => {
  const ecosystems = ["github_actions", ...PACKAGE_ECOSYSTEMS];
  assert.deepEqual(
    [...new Set(ecosystems.map(normalizePolicyEcosystem))].sort(),
    Object.keys(DEPENDENCY_FILES).sort(),
  );
});
