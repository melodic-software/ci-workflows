import assert from "node:assert/strict";
import test from "node:test";

import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

import { CHECKS_WITH_EXCLUSIONS, loadConfigStrict } from "./index.ts";

test("a file-scoped static-analysis tool takes exclusions with a reason, in the parser and in the schema", () => {
  const template = { glob: "**/*.tmpl.yaml", reason: "a Go template" };
  const withExclusions = (tool: string, exclude: unknown) => ({
    schemaVersion: 1,
    checks: { staticAnalysis: { tools: { [tool]: { exclude } } } },
  });
  const validate = compileAutomationSchema();
  const oneRule = { ...template, rule: "one-rule" };
  for (const tool of CHECKS_WITH_EXCLUSIONS) {
    const config = withExclusions(tool, [template, oneRule]);
    assert.deepEqual(loadConfigStrict(config).checks.staticAnalysis?.tools?.[tool]?.exclude, [
      template,
      oneRule,
    ]);
    assert.equal(validate(config), true, tool);
  }
  for (const [tool, exclude] of [
    ["yamllint", ["**/*.tmpl.yaml"]],
    ["yamllint", "**/*.tmpl.yaml"],
    ["yamllint", [{ glob: template.glob }]],
    ["yamllint", [{ ...template, reason: " " }]],
    ["yamllint", [{ ...template, glob: "" }]],
    ["yamllint", [{ ...template, note: "x" }]],
    ["yamllint", [{ ...template, rule: " " }]],
    ["yamllint", [{ glob: template.glob, rule: "one-rule" }]],
    ["osv-scanner", [template]],
    ["golangci", [template]],
    ["knip", [template]],
    ["not-a-tool", [template]],
  ] as const) {
    const config = withExclusions(tool, exclude);
    assert.throws(
      () => loadConfigStrict(config),
      new RegExp(`checks\\.staticAnalysis\\.tools\\.${tool}`, "u"),
    );
    assert.equal(validate(config), false, `${tool} ${JSON.stringify(exclude)}`);
  }
});

test("a tool without modes takes no mode, in the parser and in the schema", () => {
  const validate = compileAutomationSchema();
  for (const setting of [{ mode: "auto" }, { includePlugins: true }]) {
    const config = {
      schemaVersion: 1,
      checks: { staticAnalysis: { tools: { psscriptanalyzer: setting } } },
    };
    assert.throws(
      () => loadConfigStrict(config),
      /psscriptanalyzer has no \w+: every finding blocks/u,
    );
    assert.equal(validate(config), false);
  }
});
