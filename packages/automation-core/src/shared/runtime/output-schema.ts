import fs from "node:fs";
import path from "node:path";

import { isPlainObject } from "#shared/kernel/index.ts";

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

export function readOutputSchema(schemaPath: string): Record<string, unknown> {
  const schema = readJson(schemaPath);
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return schema;
  const properties = Object.entries(schema.properties).map(([name, property]) => {
    const ref = isPlainObject(property) ? property.$ref : undefined;
    if (typeof ref !== "string" || ref.startsWith("#")) return [name, property];
    const { $schema: _dialect, ...definition } = readJson(
      path.resolve(path.dirname(schemaPath), ref),
    );
    return [name, definition];
  });
  return { ...schema, properties: Object.fromEntries(properties) };
}
