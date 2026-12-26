import assert from "node:assert/strict";
import test from "node:test";

import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

import { loadConfigStrict } from "./loader.ts";

test("loadConfigStrict parses discovery defaults and explicit booleans while preserving legacy investigation fields", () => {
  const defaults = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaults.discovery, {
    crossRepoRead: false,
    strictCleanRoom: false,
  });

  const configured = loadConfigStrict({
    schemaVersion: 1,
    investigation: {
      enabled: true,
      branchPrefix: "investigation/item-",
    },
    discovery: {
      crossRepoRead: true,
      strictCleanRoom: true,
    },
  });
  assert.deepEqual(configured.discovery, {
    crossRepoRead: true,
    strictCleanRoom: true,
  });
  assert.equal(configured.investigation.enabled, true);
  assert.equal(configured.investigation.branchPrefix, "investigation/item-");
});

test("loadConfigStrict rejects malformed discovery configuration", () => {
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        discovery: { strictCleanRoom: "true" },
      }),
    /strictCleanRoom/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        discovery: { unknownFlag: true },
      }),
    /unknownFlag/u,
  );
});

test("automation.schema.json and loadConfigStrict validate top-level gardening config", () => {
  const validate = compileAutomationSchema();
  const validDoc = {
    schemaVersion: 1,
    gardening: {
      enabled: true,
      maxOpenPrs: 2,
      excludePaths: ["sources/**", "docs/**"],
    },
  };
  assert.equal(validate(validDoc), true);
  const parsed = loadConfigStrict(validDoc);
  assert.deepEqual(parsed.gardening, {
    enabled: true,
    maxOpenPrs: 2,
    excludePaths: ["sources/**", "docs/**"],
  });

  assert.equal(validate({ schemaVersion: 1, gardening: { enabled: "yes" } }), false);
  assert.equal(validate({ schemaVersion: 1, gardening: { maxOpenPrs: -1 } }), false);
  assert.equal(validate({ schemaVersion: 1, gardening: { unknownKey: true } }), false);
  assert.throws(
    () => loadConfigStrict({ schemaVersion: 1, gardening: { maxOpenPrs: "2" } }),
    /maxOpenPrs/u,
  );
});
