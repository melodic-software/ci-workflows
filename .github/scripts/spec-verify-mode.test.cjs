const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const COPIES = [
  "packages/factory-core/src/slices/pr-pipeline/spec-verify-mode.ts",
  "packages/automation-core/src/capabilities/pull-request-review/spec-verify-mode.ts",
];

test("both engines route spec-verify outcomes with the same spec-verify-mode file", () => {
  const [factory, automation] = COPIES.map((file) =>
    fs.readFileSync(path.join(ROOT, file), "utf8"),
  );
  assert.equal(factory, automation);
});
