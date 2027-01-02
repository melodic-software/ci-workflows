import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { touchesProtectedPath } from "./index.ts";

for (const [label, file, expected] of [
  ["ordinary code", { filename: "src/helper.ts" }, false],
  ["automation settings", { filename: "automation.json" }, true],
  ["repository linter settings", { filename: "repository-linter.json" }, true],
  ["a linter settings file below the top", { filename: "src/repository-linter.json" }, false],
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

test("every file that decides the merge risk is a protected path", () => {
  const capabilities = path.resolve(import.meta.dirname, "..");
  const files = readdirSync(capabilities, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(capabilities, path.join(entry.parentPath, entry.name)))
    .map((file) => file.replaceAll(path.sep, "/"))
    .filter((file) => file.split("/").some((part) => part.startsWith("merge-risk")));
  for (const known of [
    "merge-risk-classifier/classifier-verdict.ts",
    "merge-risk-policy/blast-radius.ts",
    "pull-request-review/merge-risk.ts",
    "pull-request-review/merge-risk-patterns.ts",
  ]) {
    assert.ok(files.includes(known), `${known} moved: make this test find its new place`);
  }
  const uncovered = files.filter(
    (file) =>
      !touchesProtectedPath([{ filename: `packages/automation-core/src/capabilities/${file}` }]),
  );
  assert.deepEqual(uncovered, [], "add these files to PROTECTED_PATHS in blast-radius.ts");
});
