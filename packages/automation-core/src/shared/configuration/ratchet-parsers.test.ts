import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { compileSchemaFromFile } from "#shared/runtime/index.ts";
import { DEFAULT_AUTOMATION_CONFIG, loadConfigStrict } from "./index.ts";

const MERGE_WORKFLOW = ".github/workflows/merge-pull-request.yml";

test("checks.ratchets.maxWorkflowInputsByFile parses per-file limits and defaults to empty", () => {
  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaulted.checks.ratchets.maxWorkflowInputsByFile, {});

  const configured = loadConfigStrict({
    schemaVersion: 1,
    checks: {
      ratchets: {
        maxWorkflowInputs: 7,
        maxWorkflowInputsByFile: { [MERGE_WORKFLOW]: 13 },
      },
    },
  });
  assert.equal(configured.checks.ratchets.maxWorkflowInputs, 7);
  assert.deepEqual(configured.checks.ratchets.maxWorkflowInputsByFile, {
    [MERGE_WORKFLOW]: 13,
  });
});

test("checks.ratchets.maxWorkflowInputsByFile rejects a limit that is not a positive integer", () => {
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: { maxWorkflowInputsByFile: { [MERGE_WORKFLOW]: 0 } },
        },
      }),
    /checks\.ratchets\.maxWorkflowInputsByFile/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: {
            maxWorkflowInputsByFile: { [MERGE_WORKFLOW]: 13.5 },
          },
        },
      }),
    /checks\.ratchets\.maxWorkflowInputsByFile/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: { maxWorkflowInputsByFile: [MERGE_WORKFLOW] },
        },
      }),
    /checks\.ratchets\.maxWorkflowInputsByFile/u,
  );
});

const WORKFLOW_KEY_CASES: readonly (readonly [string, boolean])[] = [
  [MERGE_WORKFLOW, true],
  [".github/workflows/x.yaml", true],
  [`./${MERGE_WORKFLOW}`, false],
  [".github\\workflows\\merge-pull-request.yml", false],
  [".github/workflows/a\\b.yml", false],
  [".github/workflows/nested/merge.yml", false],
  [".github/actions/reconcile-auto-merge/action.yml", false],
];

function findRepoRoot(): string {
  let dir = import.meta.dirname;
  while (
    dir !== path.dirname(dir) &&
    !existsSync(path.join(dir, "automation.json"))
  ) {
    dir = path.dirname(dir);
  }
  return dir;
}

function compileAutomationSchema() {
  return compileSchemaFromFile(
    path.join(findRepoRoot(), "schemas", "v1", "automation.schema.json"),
  );
}

test("the schema and the parser agree on which per-file limit keys are workflow paths", () => {
  const validate = compileAutomationSchema();
  for (const [key, accepted] of WORKFLOW_KEY_CASES) {
    const config = {
      schemaVersion: 1,
      checks: { ratchets: { maxWorkflowInputsByFile: { [key]: 13 } } },
    };
    assert.equal(validate(config), accepted, `schema: ${key}`);
    if (accepted) {
      assert.deepEqual(
        loadConfigStrict(config).checks.ratchets.maxWorkflowInputsByFile,
        { [key]: 13 },
        `parser: ${key}`,
      );
    } else {
      assert.throws(
        () => loadConfigStrict(config),
        /checks\.ratchets\.maxWorkflowInputsByFile/u,
        `parser: ${key}`,
      );
    }
  }
});

test("checks.ratchets.banIfFormatPacking defaults to error and parses modes with schema parity", () => {
  const validate = compileAutomationSchema();
  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.equal(defaulted.checks.ratchets.banIfFormatPacking, "error");
  assert.equal(
    loadConfigStrict({ schemaVersion: 1, checks: { ratchets: {} } }).checks
      .ratchets.banIfFormatPacking,
    "error",
  );

  for (const [rawValue, expected] of [
    ["off", "off"],
    ["warn", "warn"],
    ["error", "error"],
    [true, "error"],
    [false, "off"],
  ] as const) {
    const config = {
      schemaVersion: 1,
      checks: { ratchets: { banIfFormatPacking: rawValue } },
    };
    assert.equal(validate(config), true, `schema accepts ${String(rawValue)}`);
    assert.equal(
      loadConfigStrict(config).checks.ratchets.banIfFormatPacking,
      expected,
      `parser maps ${String(rawValue)} -> ${expected}`,
    );
  }

  const invalid = {
    schemaVersion: 1,
    checks: { ratchets: { banIfFormatPacking: "strict" } },
  };
  assert.equal(validate(invalid), false);
  assert.throws(
    () => loadConfigStrict(invalid),
    /checks\.ratchets\.banIfFormatPacking/u,
  );
});

test("automation.schema.json resolves ./ratchet-overrides.schema.json with additionalProperties: false", () => {
  const validate = compileAutomationSchema();
  const repoAutomation = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "automation.json"), "utf8"),
  ) as unknown;
  assert.equal(validate(repoAutomation), true, JSON.stringify(validate.errors));

  const validOverrides = {
    schemaVersion: 1,
    checks: {
      ratchets: {
        mode: "auto",
        banIfFormatPacking: "error",
        contextBudgets: {
          "AGENTS.md": { maxBytes: 3072, maxLines: 80 },
        },
      },
    },
  };
  assert.equal(validate(validOverrides), true, JSON.stringify(validate.errors));

  const unknownRatchetKey = {
    schemaVersion: 1,
    checks: {
      ratchets: {
        banIfFormatPacking: "error",
        unknownRatchetKnob: true,
      },
    },
  };
  assert.equal(validate(unknownRatchetKey), false);
});

test("checks.ratchets.contextBudgets preserves exact byte/line limits and rejects invalid entries", () => {
  const validate = compileAutomationSchema();
  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaulted.checks.ratchets.contextBudgets, {});
  assert.deepEqual(DEFAULT_AUTOMATION_CONFIG.checks.ratchets.contextBudgetsKb, {
    "AGENTS.md": 8,
    prompts: 3,
    spokes: 5,
  });
  assert.deepEqual(defaulted.checks.ratchets.contextBudgetsKb, {
    "AGENTS.md": 8,
    prompts: 3,
    spokes: 5,
  });

  const valid = {
    schemaVersion: 1,
    checks: {
      ratchets: {
        contextBudgets: {
          "AGENTS.md": { maxBytes: 1024, maxLines: 40 },
          "docs/guide.md": { maxLines: 120 },
        },
      },
    },
  };
  assert.equal(validate(valid), true, JSON.stringify(validate.errors));
  assert.deepEqual(loadConfigStrict(valid).checks.ratchets.contextBudgets, {
    "AGENTS.md": { maxBytes: 1024, maxLines: 40 },
    "docs/guide.md": { maxLines: 120 },
  });

  for (const invalidEntry of [
    { "AGENTS.md": {} },
    { "AGENTS.md": { maxBytes: 0 } },
    { "AGENTS.md": { maxLines: 1.5 } },
    { "AGENTS.md": { maxBytes: 10, extra: 1 } },
  ]) {
    const doc = {
      schemaVersion: 1,
      checks: { ratchets: { contextBudgets: invalidEntry } },
    };
    assert.equal(validate(doc), false, JSON.stringify(invalidEntry));
    assert.throws(
      () => loadConfigStrict(doc),
      /checks\.ratchets\.contextBudgets/u,
    );
  }
});
