/**
 * Ajv 2020-12 schema loader that automatically registers sibling `*.schema.json`
 * files so relative `$ref` pointers (such as `./ratchet-overrides.schema.json`)
 * resolve identically in Node/Ajv and `check-jsonschema`.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export interface JsonSchemaValidator {
  (data: unknown): boolean;
  readonly errors?: readonly Record<string, unknown>[] | null | undefined;
}

interface AjvInstance {
  addFormat?: (name: string, validator: RegExp) => void;
  addSchema: (schema: Record<string, unknown>, key?: string) => void;
  compile: (schema: Record<string, unknown>) => JsonSchemaValidator;
}

type AjvConstructor = new (opts: Record<string, unknown>) => AjvInstance;

function registerAjvFormats(require: NodeRequire, ajv: AjvInstance): boolean {
  try {
    const mod = require("ajv-formats") as
      | ((instance: unknown) => void)
      | { default?: (instance: unknown) => void };
    const addFormats = typeof mod === "function" ? mod : mod.default;
    addFormats?.(ajv);
    return addFormats !== undefined;
  } catch {
    return false;
  }
}

function attachFormats(require: NodeRequire, ajv: AjvInstance): void {
  if (!registerAjvFormats(require, ajv) && ajv.addFormat !== undefined) {
    ajv.addFormat("uri", /^https?:\/\/\S+$/u);
    ajv.addFormat("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
  }
}

function createAjv2020Instance(): AjvInstance {
  const require = createRequire(import.meta.url);
  const mod = require("ajv/dist/2020.js") as
    | AjvConstructor
    | { default?: AjvConstructor };
  const Constructor = typeof mod === "function" ? mod : mod?.default;
  if (Constructor === undefined) {
    throw new Error("Ajv 2020 constructor is required to compile JSON schemas");
  }
  const ajv = new Constructor({ allErrors: true, strict: false });
  attachFormats(require, ajv);
  return ajv;
}

/**
 * Compile a JSON Schema 2020-12 file from disk with all sibling `*.schema.json`
 * documents registered for relative `$ref` resolution.
 */
export function compileSchemaFromFile(schemaPath: string): JsonSchemaValidator {
  const absPath = path.resolve(schemaPath);
  const schemaDir = path.dirname(absPath);
  const rootName = path.basename(absPath);
  const rootSchema = JSON.parse(fs.readFileSync(absPath, "utf8")) as Record<
    string,
    unknown
  >;
  const rootId =
    typeof rootSchema.$id === "string" && rootSchema.$id.length > 0
      ? rootSchema.$id
      : undefined;
  const ajv = createAjv2020Instance();

  for (const entry of fs.readdirSync(schemaDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".schema.json") ||
      entry.name === rootName
    ) {
      continue;
    }
    const sibling = JSON.parse(
      fs.readFileSync(path.join(schemaDir, entry.name), "utf8"),
    ) as Record<string, unknown>;
    const refKey =
      rootId !== undefined ? new URL(entry.name, rootId).href : entry.name;
    ajv.addSchema(sibling, refKey);
  }

  return ajv.compile(rootSchema);
}
