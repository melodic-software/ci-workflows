import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { validatePrompts } from "../scripts/validate-prompts.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const DRAFT_07_SCHEMA = "http://json-schema.org/draft-07/schema#";
const DRAFT_2020_12_SCHEMA = "https://json-schema.org/draft/2020-12/schema";

interface FixtureOptions {
  readonly schemaContent?: string | undefined;
  readonly promptContent?: string | undefined;
  readonly manifestOverrides?: Record<string, unknown> | undefined;
}

function createPromptFixture(options: FixtureOptions): string {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "validate-prompts-auto-"));
  const capDir = path.join(
    tmp,
    "packages",
    "automation-core",
    "src",
    "capabilities",
    "demo",
  );
  mkdirSync(capDir, { recursive: true });
  writeFileSync(
    path.join(capDir, "demo.schema.json"),
    options.schemaContent ??
      JSON.stringify({ $schema: DRAFT_07_SCHEMA, type: "object" }),
  );
  writeFileSync(
    path.join(capDir, "demo.md"),
    options.promptContent ?? "Valid capability prompt content.\n",
  );
  writeFileSync(
    path.join(capDir, "demo.manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      capability: "demo",
      stage: "demo",
      allowedEffects: ["read-only"],
      outputSchema:
        "packages/automation-core/src/capabilities/demo/demo.schema.json",
      maxBytes: 512,
      ...(options.manifestOverrides ?? {}),
    }),
  );
  return tmp;
}

test("repository capability prompts and outputSchemas pass validation", () => {
  const result = validatePrompts({ repoRoot: REPO_ROOT });
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.checked, 13);
  assert.deepEqual(result.errors, []);
});

test("validatePrompts accepts Draft-07 and omitted $schema", () => {
  for (const schema of [
    { $schema: DRAFT_07_SCHEMA, type: "object" },
    { type: "object" },
  ]) {
    const tmp = createPromptFixture({ schemaContent: JSON.stringify(schema) });
    try {
      const result = validatePrompts({ repoRoot: tmp });
      assert.equal(result.ok, true, result.errors.join("\n"));
      assert.equal(result.checked, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("validatePrompts rejects Draft 2020-12, Draft-04 and unknown $schema declarations", () => {
  for (const badSchemaUri of [
    DRAFT_2020_12_SCHEMA,
    `${DRAFT_2020_12_SCHEMA}#`,
    "https://json-schema.org/draft/2019-09/schema",
    "http://json-schema.org/draft-04/schema#",
  ]) {
    const tmp = createPromptFixture({
      schemaContent: JSON.stringify({ $schema: badSchemaUri, type: "object" }),
    });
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

test("validatePrompts rejects BiDi Unicode characters and byte-budget overflows", () => {
  const bidiTmp = createPromptFixture({
    promptContent: "Safe prefix\u202Eunsafe suffix.\n",
  });
  try {
    const result = validatePrompts({ repoRoot: bidiTmp });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes("BiDi/invisible Unicode")),
      result.errors.join("\n"),
    );
  } finally {
    rmSync(bidiTmp, { recursive: true, force: true });
  }

  const overTmp = createPromptFixture({
    promptContent: "x".repeat(600),
    manifestOverrides: { maxBytes: 512 },
  });
  try {
    const result = validatePrompts({ repoRoot: overTmp });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes("exceeds budget")),
      result.errors.join("\n"),
    );
  } finally {
    rmSync(overTmp, { recursive: true, force: true });
  }
});

test("validatePrompts rejects an outputSchema that Ajv strict mode refuses", () => {
  const cases: readonly (readonly [string, object, RegExp])[] = [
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
    const tmp = createPromptFixture({ schemaContent: JSON.stringify(schema) });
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
    const tmp = createPromptFixture({ schemaContent: badContent });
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

test("validatePrompts rejects invalid allowedEffects and legacy lane manifests", () => {
  const badEffects = createPromptFixture({
    manifestOverrides: { allowedEffects: ["read"] },
  });
  try {
    const result = validatePrompts({ repoRoot: badEffects });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes("invalid allowedEffects")),
      result.errors.join("\n"),
    );
  } finally {
    rmSync(badEffects, { recursive: true, force: true });
  }

  const missingCap = createPromptFixture({
    manifestOverrides: { capability: "" },
  });
  try {
    const result = validatePrompts({ repoRoot: missingCap });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) =>
        err.includes("invalid capability identifier"),
      ),
      result.errors.join("\n"),
    );
  } finally {
    rmSync(missingCap, { recursive: true, force: true });
  }
});
