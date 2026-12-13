import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigValidationError, loadConfig } from "./index.mjs";

/** @param {string} effort */
const withEffort = (effort) =>
  loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: { stages: { work: { effort } } },
    }),
  });

test("loadConfig accepts every Claude effort level, including xhigh, and rejects unknown levels", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.doesNotThrow(() => withEffort(effort), `effort ${effort}`);
  }
  assert.throws(() => withEffort("ultra"), ConfigValidationError);
});
