import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";

import { compareCodeUnits, isPlainObject } from "#shared/kernel/index.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const AUTOMATION_SCHEMA_PATH = path.join(findRepoRoot(), "schemas", "v1", "automation.schema.json");

interface RefOccurrence {
  readonly pointer: string;
  readonly ref: string;
}

interface MetaValidateOptions {
  readonly schemaPath?: string;
  readonly strictRequired?: boolean;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isPlainObject(parsed)) {
    throw new Error(`${filePath}: JSON schema must be an object`);
  }
  return parsed;
}

function createStrictAjvForSchema(
  schema: Record<string, unknown>,
  strictRequired: boolean,
): Ajv | Ajv2020 {
  const dialect = schema.$schema;
  const options = { strict: true, strictRequired, validateFormats: false };
  if (dialect === DRAFT_2020_12) {
    return new Ajv2020(options);
  }
  if (dialect === DRAFT_07) {
    return new Ajv(options);
  }
  throw new Error(
    `Unsupported or missing $schema declaration: ${JSON.stringify(dialect)} (expected ${DRAFT_2020_12} or ${DRAFT_07})`,
  );
}

function registerSiblingSchemas(
  ajv: Ajv | Ajv2020,
  schema: Record<string, unknown>,
  schemaPath: string,
): void {
  const schemaDir = path.dirname(schemaPath);
  const schemaName = path.basename(schemaPath);
  const rootId = typeof schema.$id === "string" && schema.$id.length > 0 ? schema.$id : undefined;
  for (const name of fs.readdirSync(schemaDir).sort()) {
    if (!name.endsWith(".schema.json") || name === schemaName) {
      continue;
    }
    const sibling = readJsonObject(path.join(schemaDir, name));
    const resolvedKey = rootId === undefined ? name : new URL(name, rootId).href;
    ajv.addSchema(sibling, resolvedKey);
    if (resolvedKey !== name) {
      ajv.addSchema(sibling, name);
    }
  }
}

function metaValidateAndCompileSchema(
  schema: Record<string, unknown>,
  options: MetaValidateOptions = {},
): void {
  const ajv = createStrictAjvForSchema(schema, options.strictRequired ?? true);
  if (options.schemaPath !== undefined) {
    registerSiblingSchemas(ajv, schema, options.schemaPath);
  }
  const metaValid = ajv.validateSchema(schema);
  if (!metaValid) {
    throw new Error(`Schema failed meta-schema validation: ${ajv.errorsText(ajv.errors)}`);
  }
  ajv.compile(schema);
}

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

function collectSchemaRefs(
  node: unknown,
  pointer = "",
  refs: RefOccurrence[] = [],
): RefOccurrence[] {
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      collectSchemaRefs(item, `${pointer}/${index}`, refs);
    }
    return refs;
  }
  if (!isPlainObject(node)) {
    return refs;
  }
  if (typeof node.$ref === "string") {
    refs.push({ pointer: pointer || "#", ref: node.$ref });
  }
  for (const [key, value] of Object.entries(node)) {
    collectSchemaRefs(value, `${pointer}/${escapePointerSegment(key)}`, refs);
  }
  return refs;
}

function resolveJsonPointer(document: unknown, pointer: string): boolean {
  if (pointer === "" || pointer === "#") {
    return true;
  }
  if (!pointer.startsWith("#/")) {
    return false;
  }
  const segments = pointer
    .slice(2)
    .split("/")
    .map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  let current: unknown = document;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return false;
      }
      current = current[index];
      continue;
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) {
      return false;
    }
    current = current[segment];
  }
  return true;
}

function assertExternalRefResolves(ref: string, pointer: string, schemaPath: string): void {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(ref)) {
    throw new Error(`${schemaPath} (${pointer}): unsupported remote $ref ${JSON.stringify(ref)}`);
  }
  const hashIndex = ref.indexOf("#");
  const relativeFile = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : ref.slice(hashIndex);
  const targetPath = path.resolve(path.dirname(schemaPath), relativeFile);
  if (!fs.existsSync(targetPath)) {
    throw new Error(
      `${schemaPath} (${pointer}): unresolved file $ref ${JSON.stringify(ref)} (${targetPath} not found)`,
    );
  }
  if (fragment.length > 0) {
    const targetSchema = readJsonObject(targetPath);
    if (!resolveJsonPointer(targetSchema, fragment)) {
      throw new Error(
        `${schemaPath} (${pointer}): unresolved fragment $ref ${JSON.stringify(ref)} in ${targetPath}`,
      );
    }
  }
}

function assertAllRefsResolve(schema: Record<string, unknown>, schemaPath: string): number {
  const refs = collectSchemaRefs(schema);
  for (const { pointer, ref } of refs) {
    if (ref.startsWith("#")) {
      if (!resolveJsonPointer(schema, ref)) {
        throw new Error(
          `${schemaPath} (${pointer}): unresolved internal $ref ${JSON.stringify(ref)}`,
        );
      }
      continue;
    }
    assertExternalRefResolves(ref, pointer, schemaPath);
  }
  return refs.length;
}

function findSchemaFiles(rootDir: string): string[] {
  const searchRoots = [
    path.join(rootDir, "schemas"),
    path.join(rootDir, "evals"),
    path.join(rootDir, "packages", "automation-core", "src", "capabilities"),
  ];
  return searchRoots
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) =>
      fs
        .readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".schema.json"))
        .map((name) => path.join(dir, name)),
    )
    .sort(compareCodeUnits);
}

test("automation.schema.json passes draft 2020-12 meta-validation, Ajv strict mode, and $ref resolution", () => {
  const root = readJsonObject(AUTOMATION_SCHEMA_PATH);

  assert.equal(root.$schema, DRAFT_2020_12);
  const refCount = assertAllRefsResolve(root, AUTOMATION_SCHEMA_PATH);
  assert.ok(refCount > 0, "automation.schema.json should contain resolvable $ref entries");
  assert.doesNotThrow(
    () => metaValidateAndCompileSchema(root, { schemaPath: AUTOMATION_SCHEMA_PATH }),
    "Every standards pull request fails while this schema breaks strict mode. Fix: correct the keyword that the error names, such as a missing type beside properties. Not a fix: turning strict mode off.",
  );
});

test("every repository *.schema.json passes declared meta-schema validation, $ref resolution, and strict compilation", () => {
  const repoRoot = findRepoRoot();
  const schemaFiles = findSchemaFiles(repoRoot);
  assert.ok(
    schemaFiles.length >= 20,
    `expected repository schemas to be discovered, found ${schemaFiles.length}`,
  );

  for (const schemaPath of schemaFiles) {
    const relativePath = path.relative(repoRoot, schemaPath);
    const schema = readJsonObject(schemaPath);
    const strictRequired =
      relativePath === path.join("schemas", "v1", "automation.schema.json") ||
      schema.$schema === DRAFT_07;

    assert.doesNotThrow(
      () => assertAllRefsResolve(schema, schemaPath),
      `${relativePath}: all $ref targets must resolve`,
    );
    assert.doesNotThrow(
      () => metaValidateAndCompileSchema(schema, { schemaPath, strictRequired }),
      `${relativePath}: must pass declared meta-schema validation and strict compilation`,
    );
  }
});

test("regression (#1836): omitting type alongside properties in automation.schema.json fails strict compilation", () => {
  const mutated = readJsonObject(AUTOMATION_SCHEMA_PATH);
  const defs = mutated.$defs as Record<string, Record<string, unknown>>;
  assert.ok(
    isPlainObject(defs.repositoryScopedToolConfig),
    "expected repositoryScopedToolConfig definition in automation.schema.json",
  );
  delete defs.repositoryScopedToolConfig.type;

  assert.throws(
    () => metaValidateAndCompileSchema(mutated, { schemaPath: AUTOMATION_SCHEMA_PATH }),
    /missing type "object" for keyword "properties"/u,
  );
});

test("invalid meta-schema keywords and unsupported $schema URIs fail deterministically", () => {
  const invalidRequired = {
    $schema: DRAFT_2020_12,
    type: "object",
    required: "not-an-array",
  };
  assert.throws(() => metaValidateAndCompileSchema(invalidRequired), /meta-schema validation/u);

  const invalidProperties = {
    $schema: DRAFT_2020_12,
    type: "object",
    properties: [],
  };
  assert.throws(() => metaValidateAndCompileSchema(invalidProperties), /meta-schema validation/u);

  const unsupportedDialect = {
    $schema: "https://json-schema.org/draft/2099-01/schema",
    type: "object",
  };
  assert.throws(
    () => metaValidateAndCompileSchema(unsupportedDialect),
    /Unsupported or missing \$schema declaration/u,
  );
});

test("dangling internal and missing sibling $ref targets fail deterministically", () => {
  const danglingInternal = {
    $schema: DRAFT_2020_12,
    type: "object",
    $defs: {
      unreferencedEntry: {
        $ref: "#/$defs/doesNotExist",
      },
    },
  };
  assert.throws(
    () => assertAllRefsResolve(danglingInternal, AUTOMATION_SCHEMA_PATH),
    /unresolved internal \$ref "#\/\$defs\/doesNotExist"/u,
  );

  const missingSibling = {
    $schema: DRAFT_2020_12,
    type: "object",
    properties: {
      broken: { $ref: "./nonexistent-sibling.schema.json" },
    },
  };
  assert.throws(
    () => assertAllRefsResolve(missingSibling, AUTOMATION_SCHEMA_PATH),
    /unresolved file \$ref "\.\/nonexistent-sibling\.schema\.json"/u,
  );
});
