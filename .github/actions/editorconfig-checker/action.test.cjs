"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { evaluate } = require("../../scripts/actions-expression.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const {
  inputs,
  runs: { steps },
} = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"));
const defaults = Object.fromEntries(
  Object.entries(inputs).map(([name, input]) => [name, String(input.default)]),
);
const onMiss = {
  "editorconfig-checker-local": {
    outputs: { "should-restore": "true", "should-save": "true" },
  },
  "editorconfig-checker-cache": { outputs: {} },
};

function stepsThatRun(given) {
  return steps
    .filter(
      (step) =>
        step.if === undefined ||
        evaluate(step.if, { inputs: { ...defaults, ...given }, steps: onMiss }),
    )
    .map(({ name }) => name);
}

function settingsOn(os, name) {
  const { env } = steps.find((step) => step.name === name);
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      String(value).replace(/\$\{\{.*?\}\}/gu, (expression) =>
        String(
          evaluate(expression.replaceAll("runner.", "env."), {
            github: { event: {} },
            inputs: defaults,
            env: { os },
          }) ?? "",
        ),
      ),
    ]),
  );
}

const installSteps = [
  "Check local editorconfig-checker release asset",
  "Restore editorconfig-checker release asset",
  "Install editorconfig-checker",
  "Save editorconfig-checker release asset",
];

test("install-only prepares editorconfig-checker and checks no file", () => {
  assert.deepEqual(stepsThatRun({ "install-only": "true" }), installSteps);
  assert.deepEqual(stepsThatRun({}), [
    ...installSteps,
    "Check editorconfig conformance",
  ]);
});

test("each platform installs its own release asset under the digest pinned for it", () => {
  const releases = `https://github.com/editorconfig-checker/editorconfig-checker/releases/download/v${defaults.version}`;
  const platforms = {
    Linux: {
      BIN: "editorconfig-checker",
      SHA256: defaults.sha256,
      URL: `${releases}/editorconfig-checker-linux-amd64.tar.gz`,
    },
    Windows: {
      BIN: "editorconfig-checker.exe",
      SHA256: defaults["windows-sha256"],
      URL: `${releases}/editorconfig-checker-windows-amd64.zip`,
    },
  };
  for (const [os, { BIN, SHA256, URL }] of Object.entries(platforms)) {
    const local = settingsOn(os, installSteps[0]);
    assert.deepEqual([local.BIN, local.SHA256], [BIN, SHA256], os);
    const install = settingsOn(os, installSteps[2]);
    assert.deepEqual(
      [install.BIN, install.ARCHIVE_MEMBER, install.SHA256, install.URL],
      [BIN, BIN, SHA256, URL],
      os,
    );
  }
});
