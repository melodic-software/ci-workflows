import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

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
