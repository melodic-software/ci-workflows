import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#shared/kernel/static-analysis-tools.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

import { loadConfigStrict } from "./index.ts";

function toolsFor(checks: Record<string, unknown>): readonly string[] {
  return loadConfigStrict({ schemaVersion: 1, checks }).checks.tools;
}

test("a repository with Go, Markdown and YAML gets the linters that its checks run", () => {
  const tools = toolsFor({ languages: ["go", "markdown", "yaml"] });
  for (const tool of ["golangci-lint", "markdownlint-cli2", "yamllint", "biome", "actionlint"]) {
    assert.ok(tools.includes(tool), tool);
  }
  assert.ok(!tools.includes("ruff"));
});

test("an agent gets the tools of the checks that run in every repository", () => {
  const tools = toolsFor({ languages: ["markdown"] });
  const everywhere = ["actionlint", "biome", "editorconfig-checker", "gitleaks", "typos", "zizmor"];
  assert.deepEqual(
    everywhere.filter((tool) => !tools.includes(tool)),
    [],
  );
});

test("an agent gets every static analysis tool that runs on the files of its language", () => {
  const files = {
    shell: "run.sh",
    typescript: "src/index.ts",
    python: "src/main.py",
    dotnet: "src/Program.cs",
    go: "main.go",
    yaml: ".github/workflows/ci.yml",
    dockerfile: "Dockerfile",
    toml: "pyproject.toml",
  };
  for (const [language, sample] of Object.entries(files)) {
    const tools = toolsFor({ languages: [language] });
    const missing = Object.entries(STATIC_ANALYSIS_TOOL_REGISTRY)
      .filter(([, { files: pattern }]) => pattern.test(sample))
      .map(([name]) => (name === "golangci" ? "golangci-lint" : name))
      .filter((tool) => !tools.includes(tool));
    assert.deepEqual(missing, [], language);
  }
});

test("every language of the schema gives a list that the schema accepts, without repeats", () => {
  const schema = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  );
  const { languages, tools } = schema.properties.checks.properties;
  for (const selection of [
    ...languages.items.enum.map((name: string) => [name]),
    languages.items.enum,
  ]) {
    const chosen = toolsFor({ languages: selection });
    assert.deepEqual(chosen, [...new Set(chosen)]);
    assert.deepEqual(
      chosen.filter((tool) => !tools.items.enum.includes(tool)),
      [],
    );
  }
});

test("a checks.tools list that a repository sets wins over its languages", () => {
  for (const tools of [["shfmt"], []]) {
    assert.deepEqual(toolsFor({ languages: ["go", "markdown"], tools }), tools);
  }
});
