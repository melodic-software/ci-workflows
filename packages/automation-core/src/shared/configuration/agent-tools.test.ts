import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

import { loadConfigStrict } from "./index.ts";

const EVERY_REPOSITORY = ["osv-scanner", "check-jsonschema", "editorconfig-checker"];
const BY_LANGUAGE: Readonly<Record<string, readonly string[]>> = {
  shell: ["shellcheck", "shfmt", "ast-grep"],
  javascript: ["biome", "ast-grep"],
  typescript: ["biome", "ast-grep"],
  python: ["ruff", "ast-grep"],
  dotnet: ["ast-grep"],
  go: ["golangci-lint", "ast-grep"],
  powershell: [],
  markdown: ["markdownlint-cli2"],
  yaml: ["yamllint"],
  rust: [],
  dockerfile: ["hadolint"],
  toml: ["tombi"],
};

function toolsFor(checks: Record<string, unknown>): string[] {
  return [...loadConfigStrict({ schemaVersion: 1, checks }).checks.tools].sort();
}

test("every language the schema allows has an expectation here", () => {
  const schema = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  );
  assert.deepEqual(
    Object.keys(BY_LANGUAGE),
    schema.properties.checks.properties.languages.items.enum,
  );
});

for (const [language, tools] of Object.entries(BY_LANGUAGE)) {
  test(`without checks.tools, ${language} gives its tools and those of every repository`, () => {
    assert.deepEqual(toolsFor({ languages: [language] }), [...EVERY_REPOSITORY, ...tools].sort());
  });
}

test("the tools of several languages are listed once each", () => {
  assert.deepEqual(
    toolsFor({ languages: ["go", "markdown", "yaml"] }),
    [...EVERY_REPOSITORY, "ast-grep", "golangci-lint", "markdownlint-cli2", "yamllint"].sort(),
  );
});

test("a checks.tools list that a repository sets wins over its languages", () => {
  for (const tools of [["shfmt"], []]) {
    assert.deepEqual(toolsFor({ languages: ["go", "markdown"], tools }), tools);
  }
});
