import fs from "node:fs";
import path from "node:path";

import { isPlainObject } from "#shared/kernel/index.ts";

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

function resolveInPackage(schemaPath: string, ref: string): string {
  const sourceRoot = fs.realpathSync(path.resolve(import.meta.dirname, "../.."));
  const target = fs.realpathSync(path.resolve(path.dirname(schemaPath), ref));
  if (target.startsWith(sourceRoot + path.sep)) return target;
  throw new Error(`${schemaPath}: $ref ${ref} leaves the automation-core package`);
}

export function readOutputSchema(schemaPath: string): Record<string, unknown> {
  const schema = readJson(schemaPath);
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return schema;
  const properties = Object.entries(schema.properties).map(([name, property]) => {
    const ref = isPlainObject(property) ? property.$ref : undefined;
    if (typeof ref !== "string" || ref.startsWith("#")) return [name, property];
    const { $schema: _dialect, ...definition } = readJson(resolveInPackage(schemaPath, ref));
    return [name, definition];
  });
  return { ...schema, properties: Object.fromEntries(properties) };
}
