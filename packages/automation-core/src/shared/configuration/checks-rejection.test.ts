import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import { rejectionsFor } from "#shared/runtime/rejection-contract.fixture.ts";

import { parseAutomationConfig } from "./index.ts";

test("every checks setting takes the keys of the schema and rejects a value of another type by name", () => {
  const { $defs } = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  );
  for (const [section, definition] of [
    ["runChecks", "runChecksConfig"],
    ["codeql", "codeqlConfig"],
    ["prContract", "prContractConfig"],
  ] as const) {
    const keys = Object.keys($defs[definition].properties);
    const rejected = rejectionsFor({
      checks: { [section]: Object.fromEntries([...keys, "bogus"].map((key) => [key, null])) },
    });
    assert.deepEqual(
      rejected.map((line) => line.split(" | ")[0]),
      [...keys, "bogus"].map((key) => `checks.${section}.${key}`),
    );
    assert.equal(rejected.filter((line) => line.endsWith("| unknown-property")).length, 1);
  }
  assert.deepEqual(
    rejectionsFor({
      checks: {
        runChecks: {
          typos: "x",
          biomeIncludePlugins: {},
          ruff: {},
          ruffMode: "x",
          maxFileLinesMode: "advisory",
          commentLintScope: "x",
          typosPaths: 1,
          commentLintMaxFindings: 1.5,
          shellGlobs: [""],
        },
        codeql: { maxAgeDays: 0, bogus: 1 },
        prContract: { linkageMode: "x", holdLabel: " ", rateLimitWaitSeconds: 3601, bogus: 1 },
      },
    }),
    [
      'checks.runChecks.typos | Expected true or false, found "x". Fix: write true without quotes, and correct what the check reports. Not a fix: false without its reason | invalid-boolean',
      "checks.runChecks.biomeIncludePlugins | Expected true or false, found an object with 0 key(s). Fix: write true or false without quotes. Not a fix: deleting the setting, because the default then applies | invalid-boolean",
      "checks.runChecks.ruff | Expected true or false, found an object with 0 key(s). Fix: write the object under this tool's name in checks.staticAnalysis.tools, and delete this setting. Not a fix: false without its reason | invalid-boolean",
      'checks.runChecks.ruffMode | Invalid check mode: found "x". Fix: use one of auto, enforcing, advisory. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'checks.runChecks.maxFileLinesMode | Invalid line cap mode: found "advisory". Fix: use one of auto, enforcing. Not a fix: turning maxFileLines off, because the line cap blocks in every repository | invalid-enum',
      'checks.runChecks.commentLintScope | Expected "diff" or "repo", found "x". Fix: use one of these values. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      "checks.runChecks.typosPaths | Expected text, found 1. Fix: write one text in quotes. Not a fix: deleting the setting, because the default then applies | invalid-string",
      "checks.runChecks.commentLintMaxFindings | Expected a whole number of 0 or more, found 1.5. Fix: write the highest number of comment findings that a full run may have. Not a fix: raising it to pass new findings | invalid-integer",
      "checks.runChecks.shellGlobs[0] | Expected text, found an empty item. Fix: write the missing text, or delete the item. Not a fix: a placeholder | invalid-string",
      "checks.codeql.maxAgeDays | Expected a number above 0, found 0. Fix: use a number in that range. Not a fix: deleting the setting, because the default then applies | invalid-number",
      'checks.codeql.bogus | Unknown codeql property "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
      'checks.prContract.linkageMode | Expected "advisory" or "enforce" or "off", found "x". Fix: use one of these values. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'checks.prContract.holdLabel | Expected text with at least one character that is not a space, found " ". Fix: write it in that form. Not a fix: deleting the setting, because the default then applies | invalid-string',
      "checks.prContract.rateLimitWaitSeconds | Expected a whole number from 0 to 3600, found 3601. Fix: use a number in that range. Not a fix: deleting the setting, because the default then applies | invalid-integer",
      'checks.prContract.bogus | Unknown prContract property "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
    ],
  );
});

test("checks takes exactly the keys of the schema and rejects others by name", () => {
  const { checks } = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  ).properties;
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    checks: Object.fromEntries(
      [...Object.keys(checks.properties), "runCheck"].map((key) => [key, undefined]),
    ),
  });
  assert.equal(outcome.ok, false);
  assert.deepEqual(
    outcome.rejections.map(({ path: rejected, code }) => [rejected, code]),
    [["checks.runCheck", "unknown-property"]],
  );
});

test("the loader leaves checks.ratchets to the ratchet engine: it neither validates nor resolves it", () => {
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    checks: { ratchets: { maxWorkflowLines: "0", futureRatchet: true } },
  });
  assert.ok(outcome.ok);
  assert.equal("ratchets" in outcome.config.checks, false);
});
