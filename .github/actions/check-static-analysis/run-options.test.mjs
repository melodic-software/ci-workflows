import assert from "node:assert/strict";
import { test } from "node:test";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";

import { resolveStaticAnalysisEnv } from "./run.mjs";

test("options-json sets the enabled flag and the mode of every tool", () => {
  const options = Object.fromEntries(
    STATIC_ANALYSIS_TOOLS.flatMap((tool) => [
      [`${tool}-enabled`, false],
      [`${tool}-mode`, `mode of ${tool}`],
    ]),
  );
  assert.deepEqual(resolveStaticAnalysisEnv({ OPTIONS_JSON: JSON.stringify(options) }), {
    OPTIONS_JSON: JSON.stringify(options),
    STATIC_ANALYSIS_ENABLED_OSV_SCANNER: "false",
    STATIC_ANALYSIS_MODE_OSV_SCANNER: "mode of osv-scanner",
    STATIC_ANALYSIS_ENABLED_BIOME: "false",
    STATIC_ANALYSIS_MODE_BIOME: "mode of biome",
    STATIC_ANALYSIS_ENABLED_RUFF: "false",
    STATIC_ANALYSIS_MODE_RUFF: "mode of ruff",
    STATIC_ANALYSIS_ENABLED_KNIP: "false",
    STATIC_ANALYSIS_MODE_KNIP: "mode of knip",
    STATIC_ANALYSIS_ENABLED_AST_GREP: "false",
    STATIC_ANALYSIS_MODE_AST_GREP: "mode of ast-grep",
    STATIC_ANALYSIS_ENABLED_GOLANGCI: "false",
    STATIC_ANALYSIS_MODE_GOLANGCI: "mode of golangci",
    STATIC_ANALYSIS_ENABLED_TY: "false",
    STATIC_ANALYSIS_MODE_TY: "mode of ty",
    STATIC_ANALYSIS_ENABLED_HADOLINT: "false",
    STATIC_ANALYSIS_MODE_HADOLINT: "mode of hadolint",
    STATIC_ANALYSIS_ENABLED_YAMLLINT: "false",
    STATIC_ANALYSIS_MODE_YAMLLINT: "mode of yamllint",
    STATIC_ANALYSIS_ENABLED_TOMBI: "false",
    STATIC_ANALYSIS_MODE_TOMBI: "mode of tombi",
    STATIC_ANALYSIS_ENABLED_GDSCRIPT: "false",
    STATIC_ANALYSIS_MODE_GDSCRIPT: "mode of gdscript",
    STATIC_ANALYSIS_ENABLED_SQRUFF: "false",
    STATIC_ANALYSIS_MODE_SQRUFF: "mode of sqruff",
    STATIC_ANALYSIS_ENABLED_JQ: "false",
    STATIC_ANALYSIS_MODE_JQ: "mode of jq",
    STATIC_ANALYSIS_ENABLED_GLTF: "false",
    STATIC_ANALYSIS_MODE_GLTF: "mode of gltf",
  });
});

test("an explicit value of a tool wins over the default and over options-json", () => {
  const { STATIC_ANALYSIS_ENABLED_TY, STATIC_ANALYSIS_MODE_TY } = resolveStaticAnalysisEnv({
    STATIC_ANALYSIS_ENABLED_TY: "false",
    STATIC_ANALYSIS_MODE_TY: "advisory",
    OPTIONS_JSON: JSON.stringify({ "ty-enabled": true, "ty-mode": "enforcing" }),
  });
  assert.equal(STATIC_ANALYSIS_ENABLED_TY, "false");
  assert.equal(STATIC_ANALYSIS_MODE_TY, "advisory");
});

test("options-json switches a tool off when its enabled flag has the default value", () => {
  const { STATIC_ANALYSIS_ENABLED_TY } = resolveStaticAnalysisEnv({
    STATIC_ANALYSIS_ENABLED_TY: "true",
    OPTIONS_JSON: JSON.stringify({ "ty-enabled": false }),
  });
  assert.equal(STATIC_ANALYSIS_ENABLED_TY, "false");
});

test("include-plugins wins over biome-include-plugins", () => {
  const { INCLUDE_PLUGINS } = resolveStaticAnalysisEnv({
    OPTIONS_JSON: JSON.stringify({ "include-plugins": false, "biome-include-plugins": true }),
  });
  assert.equal(INCLUDE_PLUGINS, "false");
});
