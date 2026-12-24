import assert from "node:assert/strict";
import test from "node:test";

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
