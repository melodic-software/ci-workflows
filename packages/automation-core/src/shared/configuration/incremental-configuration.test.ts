import assert from "node:assert/strict";
import test from "node:test";

import { assertConfigRejected, validate } from "#shared/runtime/configuration.fixture.ts";

import { loadConfig, loadConfigStrict } from "./index.ts";

test("incremental stage configuration parses on both stages and execution.stages and validates against automation.schema.json", () => {
  const validDoc = {
    schemaVersion: 1,
    stages: {
      "code-review": {
        enabled: true,
        incremental: {
          enabled: true,
          partitionCache: true,
          followUpMode: "delta-focused",
          convergeAfterRound: 2,
        },
      },
      "security-review": {
        enabled: true,
        incremental: {
          enabled: true,
          carryForwardSecurityOnNonSensitiveDelta: true,
          allowTestOnlyDelta: true,
        },
      },
    },
    execution: {
      stages: {
        "code-review": {
          enabled: true,
          incremental: {
            enabled: true,
            followUpMode: "blocking-only",
            convergeAfterRound: 3,
          },
        },
      },
    },
  };
  assert.equal(validate(validDoc), true, JSON.stringify(validate.errors));

  const parsed = loadConfigStrict(validDoc);
  assert.deepEqual(parsed.stages["code-review"]?.incremental, {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  assert.deepEqual(parsed.stages["security-review"]?.incremental, {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: true,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  assert.equal(parsed.execution.stages["code-review"]?.incremental?.followUpMode, "delta-focused");

  const execOnly = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        "code-review": {
          incremental: {
            enabled: true,
            followUpMode: "blocking-only",
            convergeAfterRound: 3,
          },
        },
      },
    },
  });
  assert.equal(
    execOnly.execution.stages["code-review"]?.incremental?.followUpMode,
    "blocking-only",
  );
  assert.equal(execOnly.execution.stages["code-review"]?.incremental?.convergeAfterRound, 3);
  assert.equal(execOnly.stages["code-review"]?.incremental?.followUpMode, "blocking-only");

  assert.equal(
    validate({
      schemaVersion: 1,
      stages: {
        "code-review": {
          incremental: { enabled: true, bogusField: true },
        },
      },
    }),
    false,
  );
  assertConfigRejected(
    {
      stages: {
        "code-review": {
          incremental: { enabled: true, followUpMode: "invalid" },
        },
      },
    },
    /stages\.code-review\.incremental\.followUpMode/u,
  );
  assertConfigRejected(
    {
      stages: {
        "code-review": {
          incremental: { enabled: true, unknownField: 1 },
        },
      },
    },
    /stages\.code-review\.incremental\.unknownField/u,
  );

  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaulted.stages["code-review"]?.incremental, {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  assert.deepEqual(
    defaulted.execution.stages["security-review"]?.incremental,
    defaulted.stages["code-review"]?.incremental,
  );

  const optedOutStages = loadConfigStrict({
    schemaVersion: 1,
    stages: {
      "code-review": { incremental: { enabled: false } },
      "security-review": { incremental: { enabled: false } },
    },
  });
  assert.equal(optedOutStages.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(optedOutStages.execution.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(optedOutStages.stages["security-review"]?.incremental?.enabled, false);
  assert.equal(optedOutStages.execution.stages["security-review"]?.incremental?.enabled, false);

  const optedOutExecution = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        "code-review": { incremental: { enabled: false } },
      },
    },
  });
  assert.equal(optedOutExecution.execution.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(optedOutExecution.stages["code-review"]?.incremental?.enabled, false);
});

test("checks.codeql and checks.prContract parse, validate against schema, and reject invalid fields", () => {
  const validDoc = {
    schemaVersion: 1,
    checks: {
      codeql: {
        languages: ["actions", "go", "javascript-typescript"],
        minRateLimitRemaining: 500,
        maxAgeDays: 3.5,
      },
      prContract: {
        draft: "refuse",
        exemptAuthors: ["dependabot[bot]", "melodic-standards-sync[bot]"],
        enforceHoldLabel: true,
        allowForks: true,
        holdLabel: "needs-human",
        types: ["feat", "fix", "chore"],
        requireScope: false,
        doNotMergeLabel: "do-not-merge",
        linkageMode: "enforce",
        issueRefPattern: "#[0-9]+",
        rateLimitWaitSeconds: 120,
      },
    },
  };
  assert.equal(validate(validDoc), true, JSON.stringify(validate.errors));

  const parsed = loadConfigStrict(validDoc);
  assert.deepEqual(parsed.checks.codeql, validDoc.checks.codeql);
  assert.deepEqual(parsed.checks.prContract, validDoc.checks.prContract);
  assert.equal(loadConfig().checks.codeql, undefined);
  assert.equal(loadConfig().checks.prContract, undefined);

  assert.equal(
    validate({
      schemaVersion: 1,
      checks: { codeql: { languages: ["rust"] } },
    }),
    false,
  );
  assert.equal(
    validate({
      schemaVersion: 1,
      checks: { codeql: { languages: [] } },
    }),
    false,
  );
  assert.equal(
    validate({
      schemaVersion: 1,
      checks: { prContract: { rateLimitWaitSeconds: 3601 } },
    }),
    false,
  );
  assertConfigRejected(
    {
      checks: { codeql: { languages: ["actions", "actions"] } },
    },
    /checks\.codeql\.languages\[1\]/u,
  );
  assertConfigRejected(
    {
      checks: { codeql: { maxAgeDays: 0 } },
    },
    /checks\.codeql\.maxAgeDays/u,
  );
  assertConfigRejected(
    {
      checks: { prContract: { draft: "maybe" } },
    },
    /checks\.prContract\.draft/u,
  );
  assertConfigRejected(
    {
      checks: { prContract: { unknownKey: true } },
    },
    /checks\.prContract\.unknownKey/u,
  );
});
