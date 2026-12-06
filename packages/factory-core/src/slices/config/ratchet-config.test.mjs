import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ConfigValidationError,
  DEFAULT_FACTORY_CONFIG,
  loadConfig,
} from "./index.mjs";

test("checks.ratchets defaults and overrides support quality ratchets and mutation kill rate", () => {
  assert.equal(DEFAULT_FACTORY_CONFIG.checks.ratchets.maxInlineScriptLines, 15);
  assert.equal(
    DEFAULT_FACTORY_CONFIG.checks.ratchets.noDeepParentTraversal,
    "error",
  );
  assert.equal(DEFAULT_FACTORY_CONFIG.checks.ratchets.cantFailTests, "error");
  assert.equal(
    DEFAULT_FACTORY_CONFIG.checks.ratchets.mutationMinKillRatePct,
    60,
  );

  const cfg = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      checks: {
        ratchets: {
          maxInlineScriptLines: 10,
          noDeepParentTraversal: "warn",
          cantFailTests: "off",
          mutationMinKillRatePct: 80,
        },
      },
    }),
  });
  assert.equal(cfg.checks.ratchets.maxInlineScriptLines, 10);
  assert.equal(cfg.checks.ratchets.noDeepParentTraversal, "warn");
  assert.equal(cfg.checks.ratchets.cantFailTests, "off");
  assert.equal(cfg.checks.ratchets.mutationMinKillRatePct, 80);
});

test("checks.ratchets rejects invalid quality ratchet thresholds and enum values", () => {
  for (const badRatchets of [
    { maxInlineScriptLines: 0 },
    { noDeepParentTraversal: "block" },
    { cantFailTests: "strict" },
    { mutationMinKillRatePct: 0 },
    { mutationMinKillRatePct: 101 },
    { unknownRatchet: true },
  ]) {
    assert.throws(
      () =>
        loadConfig({
          ".factory.json": JSON.stringify({
            schemaVersion: 1,
            checks: { ratchets: badRatchets },
          }),
        }),
      ConfigValidationError,
    );
  }
});
