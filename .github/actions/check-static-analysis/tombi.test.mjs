import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

import { changeFixtureRepo, initFixtureRepo, runProbe, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { withTombiLintEnv } from "./tools/tombi.mjs";

const STANDARDS_TOMBI_TOML = `toml-version = "v1.0.0"

[[schemas]]
path = "schemas/ruff.schema.json"
include = ["ruff.toml", "**/ruff.toml"]
`;

const RUFF_SCHEMA = JSON.stringify({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  properties: {
    "line-length": { type: "integer", minimum: 1 },
  },
});

function createTombiStandards(t) {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-tombi-std-"));
  writeFiles(standardsDir, {
    "components/tombi/tombi.toml": STANDARDS_TOMBI_TOML,
    "components/tombi/schemas/ruff.schema.json": RUFF_SCHEMA,
  });
  t.after(() => fs.rmSync(standardsDir, { recursive: true, force: true }));
  return standardsDir;
}

function checkTombiScenario(t, scenario, { standardsDir = createTombiStandards(t) } = {}) {
  const { dir, gitEnv, git } = changeFixtureRepo({
    ...scenario,
    base: { "README.md": "x\n", ...scenario.base },
  });
  git("add", "-A");
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "sa-tombi-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  });
  return runStaticAnalysisCheck({
    tool: "tombi",
    rootDir: dir,
    baseRef: "main",
    mode: "enforcing",
    standardsDir,
    env: { ...gitEnv, HOME: isolatedHome, XDG_CONFIG_HOME: isolatedHome, APPDATA: isolatedHome },
  });
}

test("tombi declares readsStandards and probe requests standards checkout", () => {
  assert.equal(STATIC_ANALYSIS_TOOL_REGISTRY.tombi.readsStandards, true);
  const { dir, gitEnv } = initFixtureRepo({ "ruff.toml": "line-length = 100\n" });
  try {
    const probeOutput = runProbe(dir, { ...gitEnv, TOOLS_LIST: "tombi" });
    assert.match(probeOutput, /^needs-standards=true$/mu);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withTombiLintEnv stages standards tombi config and schemas, cleans up, and no-ops when absent", (t) => {
  const standardsDir = createTombiStandards(t);
  const baseEnv = { PATH: "/usr/bin" };
  let stagedHome = "";

  const result = withTombiLintEnv(standardsDir, baseEnv, (lintEnv) => {
    stagedHome = lintEnv.XDG_CONFIG_HOME;
    assert.equal(lintEnv.APPDATA, stagedHome);
    assert.equal(
      fs.readFileSync(path.join(stagedHome, "tombi", "config.toml"), "utf8"),
      STANDARDS_TOMBI_TOML,
    );
    assert.equal(
      fs.readFileSync(path.join(stagedHome, "tombi", "schemas", "ruff.schema.json"), "utf8"),
      RUFF_SCHEMA,
    );
    return "ok";
  });

  assert.equal(result, "ok");
  assert.equal(fs.existsSync(stagedHome), false);

  const emptyStandards = fs.mkdtempSync(path.join(os.tmpdir(), "sa-tombi-empty-std-"));
  t.after(() => fs.rmSync(emptyStandards, { recursive: true, force: true }));
  assert.equal(
    withTombiLintEnv("", baseEnv, (env) => env),
    baseEnv,
  );
  assert.equal(
    withTombiLintEnv(emptyStandards, baseEnv, (env) => env),
    baseEnv,
  );
});

test("tombi validates against standards offline schemas when repository has no tombi config", (t) => {
  const invalid = checkTombiScenario(t, {
    edit: { "ruff.toml": 'line-length = "not-a-number"\n' },
  });
  assert.equal(invalid.ok, false);
  assert.deepEqual(
    invalid.blockingFindings.map(({ file, code }) => [file, code]),
    [["ruff.toml", "jsonschema/type-mismatch"]],
  );

  const valid = checkTombiScenario(t, {
    edit: { "ruff.toml": "line-length = 100\n" },
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.blockingFindings, []);
});

test("tombi still applies standards offline schemas when pyproject.toml has no tool.tombi section", (t) => {
  const result = checkTombiScenario(t, {
    base: { "pyproject.toml": '[project]\nname = "demo"\n' },
    edit: { "ruff.toml": 'line-length = "bad"\n' },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.blockingFindings.map(({ file, code }) => [file, code]),
    [["ruff.toml", "jsonschema/type-mismatch"]],
  );
});

test("repo-local tombi.toml and pyproject.toml tool.tombi take precedence over standards schemas", (t) => {
  const withTombiToml = checkTombiScenario(t, {
    base: { "tombi.toml": 'toml-version = "v1.0.0"\n' },
    edit: { "ruff.toml": 'line-length = "bad"\n' },
  });
  assert.equal(withTombiToml.ok, true);

  const withPyprojectTombi = checkTombiScenario(t, {
    base: {
      "pyproject.toml": '[project]\nname = "demo"\n\n[tool.tombi]\ntoml-version = "v1.0.0"\n',
    },
    edit: { "ruff.toml": 'line-length = "bad"\n' },
  });
  assert.equal(withPyprojectTombi.ok, true);
});

test("adding a repo-local tombi.toml in a PR cannot hide a standards offline-schema finding", (t) => {
  const result = checkTombiScenario(t, {
    edit: {
      "tombi.toml": 'toml-version = "v1.0.0"\n',
      "ruff.toml": 'line-length = "bad"\n',
    },
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.blockingFindings.some(
      ({ file, code }) => file === "ruff.toml" && code === "jsonschema/type-mismatch",
    ),
  );
});
