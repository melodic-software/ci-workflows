import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  defaultPolicyPath,
  getPrimaryTier,
  loadFailoverPolicy,
  validateFailoverPolicy,
} from "./policy.ts";
import { TIER_KINDS } from "./types.ts";

const DEFAULT_POLICY = loadFailoverPolicy();
const INCLUDED_ACTIONS_COMPUTE_USD = 300;
const LABELS_THAT_CANNOT_ADD_BILLING = new Set([
  "ubuntu-slim",
  "ubuntu-24.04",
  "ci-budget-paused",
]);

describe("owner's rule: zero extra billing", () => {
  test("no tier can name a machine that can bill", () => {
    assert.deepEqual(Object.values(TIER_KINDS), ["primary-budget", "pause"]);
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, "runner-tiers.schema.json"),
        "utf8",
      ),
    ) as { $defs: Record<string, { properties?: Record<string, unknown> }> };
    assert.deepEqual(
      Object.values(schema.$defs).flatMap(
        (definition) => definition.properties?.kind ?? [],
      ),
      [{ const: "primary-budget" }, { const: "pause" }],
    );

    assert.deepEqual(
      DEFAULT_POLICY.tiers.map((tier) => tier.kind),
      ["primary-budget", "pause"],
    );
    const labels = DEFAULT_POLICY.tiers.flatMap((tier) =>
      Object.values(tier.roleTargets),
    );
    assert.deepEqual(
      labels.filter((label) => !LABELS_THAT_CANNOT_ADD_BILLING.has(label)),
      [],
    );
    assert.ok(
      getPrimaryTier(DEFAULT_POLICY).monthlyBudgetUsd <=
        INCLUDED_ACTIONS_COMPUTE_USD,
    );
  });

  test("a paid or free-allowance tier is refused", () => {
    const refusedTiers = [
      {
        kind: "paid-metered",
        ratePerMinuteUsd: 0.00125,
        softAlertUsd: 25,
        hardStopUsd: 45,
      },
      { kind: "free-minutes", freeMinutesCap: 3000, tripMinutes: 2700 },
    ];
    for (const refused of refusedTiers) {
      const raw = JSON.parse(fs.readFileSync(defaultPolicyPath(), "utf8")) as {
        tiers: unknown[];
      };
      raw.tiers.splice(1, 0, {
        id: "overflow",
        displayName: "Overflow",
        roleTargets: getPrimaryTier(DEFAULT_POLICY).roleTargets,
        ...refused,
      });
      assert.throws(
        () => validateFailoverPolicy(raw),
        /is not a supported tier kind/u,
      );
    }
  });
});
