import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { validatePrompts } from "../scripts/validate-prompts.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const DRAFT_07_SCHEMA = "http://json-schema.org/draft-07/schema#";

/**
 * Create an isolated fixture repository containing a single slice prompt, manifest, and outputSchema.
 * @param {string} schemaContent
 * @returns {string}
 */
function createPromptFixture(schemaContent) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "validate-prompts-schema-"));
  const sliceDir = path.join(
    tmp,
    "packages",
    "factory-core",
    "src",
    "slices",
    "demo",
  );
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(path.join(sliceDir, "demo.schema.json"), schemaContent);
  writeFileSync(path.join(sliceDir, "demo.md"), "Valid prompt content.\n");
  writeFileSync(
    path.join(sliceDir, "demo.manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      lane: "demo",
      effect: "read",
      outputSchema: "packages/factory-core/src/slices/demo/demo.schema.json",
      maxBytes: 512,
    }),
  );
  return tmp;
}

test("repository slice prompts and outputSchemas validate cleanly under Draft-07", () => {
  const result = validatePrompts({ repoRoot: REPO_ROOT });
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.checked, 9);
  assert.deepEqual(result.errors, []);
});

test("validatePrompts accepts Draft-07 $schema and omitted $schema on outputSchema", () => {
  for (const schema of [
    { $schema: DRAFT_07_SCHEMA, type: "object" },
    { type: "object" },
  ]) {
    const tmp = createPromptFixture(JSON.stringify(schema));
    try {
      const result = validatePrompts({ repoRoot: tmp });
      assert.equal(result.ok, true, result.errors.join("\n"));
      assert.equal(result.checked, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("validatePrompts rejects Draft 2020-12 and other non-Draft-07 $schema declarations", () => {
  for (const badSchemaUri of [
    "https://json-schema.org/draft/2020-12/schema",
    "https://json-schema.org/draft/2019-09/schema",
    "http://json-schema.org/draft-04/schema#",
  ]) {
    const tmp = createPromptFixture(
      JSON.stringify({ $schema: badSchemaUri, type: "object" }),
    );
    try {
      const result = validatePrompts({ repoRoot: tmp });
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some(
          (err) =>
            err.includes("outputSchema $schema must be") &&
            err.includes(badSchemaUri),
        ),
        result.errors.join("\n"),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("validatePrompts rejects an outputSchema that Ajv strict mode refuses", () => {
  /** @type {readonly (readonly [string, object, RegExp])[]} */
  const cases = [
    [
      "unknown keyword",
      { type: "object", extraProperties: false },
      /unknown keyword: "extraProperties"/u,
    ],
    [
      "keyword without its type",
      { type: "object", properties: { a: { minItems: 1 } } },
      /missing type "array" for keyword "minItems"/u,
    ],
    [
      "required name that is not a property",
      { type: "object", properties: { a: {} }, required: ["b"] },
      /required property "b" is not defined/u,
    ],
    ["unknown type", { type: "text" }, /schema is invalid/u],
  ];
  for (const [name, schema, message] of cases) {
    const tmp = createPromptFixture(JSON.stringify(schema));
    try {
      const result = validatePrompts({ repoRoot: tmp });
      assert.equal(result.ok, false, name);
      assert.equal(result.errors.length, 1, result.errors.join("\n"));
      assert.match(
        result.errors[0] ?? "",
        /does not compile in Ajv strict mode/u,
      );
      assert.match(result.errors[0] ?? "", message);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("validatePrompts rejects invalid JSON or non-object outputSchema files", () => {
  for (const badContent of ["{not-json", "[]", "null"]) {
    const tmp = createPromptFixture(badContent);
    try {
      const result = validatePrompts({ repoRoot: tmp });
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some((err) => err.includes("outputSchema")),
        result.errors.join("\n"),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});
