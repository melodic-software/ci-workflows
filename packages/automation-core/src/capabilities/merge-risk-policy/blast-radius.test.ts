import assert from "node:assert/strict";
import test from "node:test";

import { touchesProtectedPath } from "./index.ts";

for (const [label, file, expected] of [
  ["ordinary code", { filename: "src/helper.ts" }, false],
  ["automation settings", { filename: "automation.json" }, true],
  ["review rules", { filename: "docs/review/policy.md" }, true],
  ["a workflow", { filename: ".github/workflows/ci.yml" }, true],
  ["a nested network policy", { filename: "infra/tailscale/policy.hujson" }, true],
  ["a merge policy", { filename: "components/dependabot-policy/policy.json" }, true],
  ["infrastructure code", { filename: "infra/main.tf" }, true],
  [
    "a package that runs before sudo is removed",
    { filename: "vendor/playwright/package-lock.json" },
    true,
  ],
  [
    "a rename away from a protected path",
    { filename: "docs/old.txt", oldFilename: ".github/CODEOWNERS", status: "R100" },
    true,
  ],
  [
    "a copy of a protected file",
    { filename: "docs/copy.txt", oldFilename: ".github/CODEOWNERS", status: "C100" },
    false,
  ],
] as const) {
  test(`touchesProtectedPath is ${expected} for ${label}`, () => {
    assert.equal(touchesProtectedPath([file]), expected);
  });
}
