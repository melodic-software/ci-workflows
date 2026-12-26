import { isPlainObject } from "#shared/kernel/index.ts";

const UNSUPPORTED_CODEX_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "$id",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "not",
  "patternProperties",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "unevaluatedProperties",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "default",
]);

function schemaAllowsNullDirect(node: Readonly<Record<string, unknown>>): boolean {
  if (node.type === "null") {
    return true;
  }
  if (Array.isArray(node.type) && node.type.includes("null")) {
    return true;
  }
  if (Array.isArray(node.enum) && node.enum.includes(null)) {
    return true;
  }
  const branches = Array.isArray(node.anyOf)
    ? node.anyOf
    : Array.isArray(node.oneOf)
      ? node.oneOf
      : undefined;
  return (
    branches?.some((branch) => isPlainObject(branch) && schemaAllowsNullDirect(branch)) ?? false
  );
}

function makeNullableSchema(
  node: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (schemaAllowsNullDirect(node)) {
    return node;
  }
  const withNullableEnum = (base: Record<string, unknown>): Record<string, unknown> => {
    if (Array.isArray(base.enum) && !base.enum.includes(null)) {
      base.enum = [...base.enum, null];
    }
    return base;
  };
  if (typeof node.type === "string") {
    return withNullableEnum({ ...node, type: [node.type, "null"] });
  }
  if (Array.isArray(node.type)) {
    return withNullableEnum({ ...node, type: [...node.type, "null"] });
  }
  return { anyOf: [node, { type: "null" }] };
}

function adaptSchemaArray(items: readonly unknown[]): unknown[] {
  return items.map((entry) => (isPlainObject(entry) ? adaptSchemaNode(entry) : entry));
}

function adaptRecordMap(
  entries: Readonly<Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (isPlainObject(value)) {
      result[key] = adaptSchemaNode(value);
    }
  }
  return result;
}

function adaptPropertiesBlock(
  rawProps: Readonly<Record<string, unknown>>,
  originalRequired: ReadonlySet<string>,
): Record<string, Record<string, unknown>> {
  const adapted: Record<string, Record<string, unknown>> = {};
  for (const [propName, propSchema] of Object.entries(rawProps)) {
    if (!isPlainObject(propSchema)) {
      continue;
    }
    const transformed = adaptSchemaNode(propSchema);
    adapted[propName] = originalRequired.has(propName)
      ? transformed
      : { ...makeNullableSchema(transformed) };
  }
  return adapted;
}

function readRequiredKeySet(node: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  if (!Array.isArray(node.required)) {
    return new Set();
  }
  return new Set(node.required.filter((entry): entry is string => typeof entry === "string"));
}

function applySchemaKeyword(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
  originalRequired: ReadonlySet<string>,
): void {
  if (
    UNSUPPORTED_CODEX_SCHEMA_KEYS.has(key) ||
    key === "required" ||
    key === "additionalProperties"
  ) {
    return;
  }
  if (key === "properties" && isPlainObject(value)) {
    const adaptedProps = adaptPropertiesBlock(value, originalRequired);
    out.properties = adaptedProps;
    out.required = Object.keys(adaptedProps);
    out.additionalProperties = false;
    return;
  }
  if (key === "items" && isPlainObject(value)) {
    out.items = adaptSchemaNode(value);
    return;
  }
  if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
    out.anyOf = adaptSchemaArray(value);
    return;
  }
  if (key === "allOf" && Array.isArray(value)) {
    out.allOf = adaptSchemaArray(value);
    return;
  }
  if ((key === "$defs" || key === "definitions") && isPlainObject(value)) {
    out[key] = adaptRecordMap(value);
    return;
  }
  out[key] = value;
}

function inferJsonSchemaType(value: unknown): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (Array.isArray(value)) return "array";
  if (isPlainObject(value)) return "object";
  return undefined;
}

function deriveMissingLiteralType(out: Record<string, unknown>): void {
  if (out.type !== undefined || out.anyOf !== undefined || out.$ref !== undefined) {
    return;
  }
  if (Object.hasOwn(out, "const")) {
    const inferred = inferJsonSchemaType(out.const);
    if (inferred !== undefined) {
      out.type = inferred;
    }
    return;
  }
  if (!Array.isArray(out.enum) || out.enum.length === 0) {
    return;
  }
  const types = [
    ...new Set(
      out.enum
        .map((entry) => inferJsonSchemaType(entry))
        .filter((entry): entry is string => entry !== undefined),
    ),
  ];
  if (types.length === 1) {
    out.type = types[0];
  } else if (types.length > 1) {
    out.type = types;
  }
}

function adaptSchemaNode(node: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const originalRequired = readRequiredKeySet(node);
  for (const [key, value] of Object.entries(node)) {
    applySchemaKeyword(out, key, value, originalRequired);
  }
  deriveMissingLiteralType(out);
  if (out.properties === undefined && node.type === "object") {
    out.additionalProperties = false;
  }
  return out;
}

export function adaptSchemaForCodex(
  schema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return adaptSchemaNode(schema);
}

function resolveSchemaRef(
  node: Readonly<Record<string, unknown>>,
  rootSchema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (typeof node.$ref !== "string" || !node.$ref.startsWith("#/")) {
    return node;
  }
  let current: unknown = rootSchema;
  for (const segment of node.$ref.slice(2).split("/")) {
    if (!isPlainObject(current)) {
      return node;
    }
    current = current[segment];
  }
  return isPlainObject(current) ? current : node;
}

function shouldOmitNullableOptional(
  entry: unknown,
  key: string,
  required: ReadonlySet<string>,
  propSchema: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return (
    entry === null &&
    !required.has(key) &&
    propSchema !== undefined &&
    !schemaAllowsNullDirect(propSchema)
  );
}

function denormalizeObject(
  value: Readonly<Record<string, unknown>>,
  resolved: Readonly<Record<string, unknown>>,
  props: Readonly<Record<string, unknown>>,
  rootSchema: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const required = readRequiredKeySet(resolved);
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const rawPropSchema = props[key];
    const propSchema = isPlainObject(rawPropSchema)
      ? resolveSchemaRef(rawPropSchema, rootSchema)
      : undefined;
    if (shouldOmitNullableOptional(entry, key, required, propSchema)) {
      continue;
    }
    cleaned[key] =
      propSchema === undefined ? entry : denormalizeValue(entry, propSchema, rootSchema);
  }
  return cleaned;
}

function denormalizeValue(
  value: unknown,
  schema: Readonly<Record<string, unknown>>,
  rootSchema: Readonly<Record<string, unknown>>,
): unknown {
  const resolved = resolveSchemaRef(schema, rootSchema);
  if (Array.isArray(value)) {
    const itemSchema = isPlainObject(resolved.items) ? resolved.items : undefined;
    return itemSchema === undefined
      ? value
      : value.map((entry) => denormalizeValue(entry, itemSchema, rootSchema));
  }
  if (!isPlainObject(value) || !isPlainObject(resolved.properties)) {
    return value;
  }
  return denormalizeObject(value, resolved, resolved.properties, rootSchema);
}

export function denormalizeCodexStructuredOutput(
  rawOutput: unknown,
  originalSchema: Readonly<Record<string, unknown>>,
): unknown {
  return denormalizeValue(rawOutput, originalSchema, originalSchema);
}
