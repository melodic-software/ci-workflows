/**
 * Pure-JS parser for `.factory.json` `checks.ratchets`.
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_FACTORY_CONFIG } from "./config-defaults.mjs";

/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */

const ALLOWED_RATCHET_LEVELS = new Set(["off", "warn", "error"]);
const ALLOWED_RATCHET_KEYS = new Set([
  "maxInlineRunLines",
  "maxInlineScriptLines",
  "maxParams",
  "bidiUnicode",
  "noDeepParentTraversal",
  "cantFailTests",
  "mutationMinKillRatePct",
  "contextBudgetsKb",
]);

/**
 * Parse and validate `checks.ratchets` against defaults and bounds.
 * @param {unknown} raw
 * @param {{
 *   readonly expectRecord: (value: unknown, field: string) => Record<string, unknown>;
 *   readonly assertAllowedKeys: (obj: Record<string, unknown>, allowed: ReadonlySet<string>, field: string) => void;
 *   readonly assertEnum: (value: unknown, allowed: ReadonlySet<string>, message: string) => void;
 *   readonly assertPositiveInt: (value: unknown, message: string) => void;
 *   readonly ConfigValidationError: new (message: string) => Error;
 * }} helpers
 * @returns {ResolvedFactoryConfig["checks"]["ratchets"]}
 */
export function parseChecksRatchets(raw, helpers) {
  const base = DEFAULT_FACTORY_CONFIG.checks.ratchets;
  if (raw === undefined) return base;
  const obj = helpers.expectRecord(raw, "checks.ratchets");
  helpers.assertAllowedKeys(obj, ALLOWED_RATCHET_KEYS, "checks.ratchets");

  const maxInlineRunLines = obj.maxInlineRunLines ?? base.maxInlineRunLines;
  const maxInlineScriptLines =
    obj.maxInlineScriptLines ?? base.maxInlineScriptLines;
  const maxParams = obj.maxParams ?? base.maxParams;
  const bidiUnicode = obj.bidiUnicode ?? base.bidiUnicode;
  const noDeepParentTraversal =
    obj.noDeepParentTraversal ?? base.noDeepParentTraversal;
  const cantFailTests = obj.cantFailTests ?? base.cantFailTests;
  const mutationMinKillRatePct =
    obj.mutationMinKillRatePct ?? base.mutationMinKillRatePct;

  helpers.assertPositiveInt(
    maxInlineRunLines,
    "checks.ratchets.maxInlineRunLines must be a positive integer",
  );
  helpers.assertPositiveInt(
    maxInlineScriptLines,
    "checks.ratchets.maxInlineScriptLines must be a positive integer",
  );
  helpers.assertPositiveInt(
    maxParams,
    "checks.ratchets.maxParams must be a positive integer",
  );
  helpers.assertPositiveInt(
    mutationMinKillRatePct,
    "checks.ratchets.mutationMinKillRatePct must be an integer between 1 and 100",
  );
  if (/** @type {number} */ (mutationMinKillRatePct) > 100) {
    throw new helpers.ConfigValidationError(
      "checks.ratchets.mutationMinKillRatePct must be an integer between 1 and 100",
    );
  }
  helpers.assertEnum(
    bidiUnicode,
    ALLOWED_RATCHET_LEVELS,
    "checks.ratchets.bidiUnicode must be off, warn, or error",
  );
  helpers.assertEnum(
    noDeepParentTraversal,
    ALLOWED_RATCHET_LEVELS,
    "checks.ratchets.noDeepParentTraversal must be off, warn, or error",
  );
  helpers.assertEnum(
    cantFailTests,
    ALLOWED_RATCHET_LEVELS,
    "checks.ratchets.cantFailTests must be off, warn, or error",
  );

  const budgets = { ...base.contextBudgetsKb };
  if (obj.contextBudgetsKb !== undefined) {
    const budgetMap = helpers.expectRecord(
      obj.contextBudgetsKb,
      "checks.ratchets.contextBudgetsKb",
    );
    for (const [key, val] of Object.entries(budgetMap)) {
      helpers.assertPositiveInt(
        val,
        `checks.ratchets.contextBudgetsKb.${key} must be a positive integer`,
      );
      budgets[key] = /** @type {number} */ (val);
    }
  }

  return Object.freeze({
    maxInlineRunLines: /** @type {number} */ (maxInlineRunLines),
    maxInlineScriptLines: /** @type {number} */ (maxInlineScriptLines),
    maxParams: /** @type {number} */ (maxParams),
    bidiUnicode: /** @type {"off" | "warn" | "error"} */ (bidiUnicode),
    noDeepParentTraversal: /** @type {"off" | "warn" | "error"} */ (
      noDeepParentTraversal
    ),
    cantFailTests: /** @type {"off" | "warn" | "error"} */ (cantFailTests),
    mutationMinKillRatePct: /** @type {number} */ (mutationMinKillRatePct),
    contextBudgetsKb: Object.freeze(budgets),
  });
}
