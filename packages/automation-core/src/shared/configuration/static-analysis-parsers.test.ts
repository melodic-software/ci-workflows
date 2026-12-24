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
  const oneRule = {
    ...template,
    rule: "one-rule",
    reason: "false-positive: a Go template: https://example.invalid/why",
  };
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

test("an unknown key of an exclusion is named, and deleting a misspelled rule is no fix", () => {
  const entry = {
    glob: "**",
    rul: "one-rule",
    reason: "false-positive: a Go template: https://example.invalid/why",
  };
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: { staticAnalysis: { tools: { biome: { exclude: [entry] } } } },
      }),
    /: checks\.staticAnalysis\.tools\.biome\.exclude\[0\]\.rul: Unknown exclude key "rul"\. Fix: spell it "glob", "rule" or "reason"[^;]*; [^;]* Not a fix: deleting a misspelled "rule", because the entry then leaves out the files for every rule$/u,
  );
});

test("an exclusion of one rule needs a category, a reason and a link, and one of whole files does not", () => {
  const validate = compileAutomationSchema();
  const LINK = "https://example.invalid/decision";
  const withReason = (reason: string, rule?: string) => ({
    schemaVersion: 1,
    checks: {
      staticAnalysis: {
        tools: {
          biome: { exclude: [{ glob: "**", reason, ...(rule && { rule }) }] },
        },
      },
    },
  });
  for (const reason of [
    `outside-limit: the host fixes the name: ${LINK}`,
    `false-positive: the rule reads a quoted example: ${LINK}`,
    `owner-keep: the owner prefers the short form: ${LINK}`,
  ]) {
    assert.doesNotThrow(() => loadConfigStrict(withReason(reason, "one-rule")), reason);
    assert.equal(validate(withReason(reason, "one-rule")), true, reason);
  }
  for (const reason of [
    "a generated file",
    "outside-limit:",
    "outside-limit: the host fixes the name",
    `outside-limit: .: ${LINK}`,
    `outside-limit: x: ${LINK}`,
    `outside-limit: ${LINK}`,
    "convenience: the rule is noisy",
    "owner-keep: the owner prefers the short form",
  ]) {
    assert.throws(
      () => loadConfigStrict(withReason(reason, "one-rule")),
      /biome\.exclude\[0\]\.reason: .*<category>: <why>: <link to the evidence>.* Fix: .* Not a fix: /u,
      reason,
    );
    assert.equal(validate(withReason(reason, "one-rule")), false, reason);
    assert.doesNotThrow(() => loadConfigStrict(withReason(reason)), reason);
    assert.equal(validate(withReason(reason)), true, reason);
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
