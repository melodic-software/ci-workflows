import assert from "node:assert/strict";
import { test } from "node:test";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/types";

import { resolveStaticAnalysisEnv } from "./run.mjs";

test("options-json sets the enabled flag and the mode of every tool", () => {
  const options = Object.fromEntries(
    STATIC_ANALYSIS_TOOLS.flatMap((tool) => [
      [`${tool}-enabled`, false],
      [`${tool}-mode`, `mode of ${tool}`],
    ]),
  );
  const { OPTIONS_JSON: _options, ...env } = resolveStaticAnalysisEnv({
    OPTIONS_JSON: JSON.stringify(options),
  });
  assert.equal(env.STATIC_ANALYSIS_ENABLED_OSV_SCANNER, "false");
  assert.equal(env.STATIC_ANALYSIS_MODE_OSV_SCANNER, "mode of osv-scanner");
  assert.deepEqual(
    Object.values(env).sort(),
    STATIC_ANALYSIS_TOOLS.flatMap((tool) => ["false", `mode of ${tool}`]).sort(),
  );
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
