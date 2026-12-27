import { readFileSync } from "node:fs";
import path from "node:path";

type Schema = Readonly<Record<string, unknown>>;

export interface SchemaInFile {
  readonly schema: Schema;
  readonly file: string;
}

const UNKNOWN_KEY = "no-such-key";

const VALUES_OF_EVERY_TYPE: readonly unknown[] = [null, true, 0, 1.5, "", "!", [], {}];

const TEXTS = [
  "no-such-value",
  "NO_SUCH_VALUE",
  "1",
  "https://example.com/a",
  "docs.example.com",
  "bash scripts/bootstrap.sh",
  "none",
];

const BLANK_TEXT = " ";

const padded = (value: unknown): readonly string[] =>
  typeof value === "string" ? [`${value} `, ` ${value}`, `${value}\n`] : [];

const CHECK_OFF_REASON = "false-positive: a sample: https://example.com/a";

const isObject = (value: unknown): value is Schema =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const asObject = (value: unknown): Schema => (isObject(value) ? value : {});

const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const schemasByFile = new Map<string, Schema>();

function readSchema(file: string): Schema {
  const schema = schemasByFile.get(file) ?? JSON.parse(readFileSync(file, "utf8"));
  schemasByFile.set(file, schema);
  return schema;
}

function resolveReference(node: SchemaInFile): SchemaInFile {
  const { $ref: reference, ...own } = node.schema;
  if (typeof reference !== "string") return node;
  const [fileName = "", pointer = ""] = reference.split("#");
  const file = fileName === "" ? node.file : path.join(path.dirname(node.file), fileName);
  const target = pointer
    .split("/")
    .slice(1)
    .reduce((schema, key) => asObject(schema[key]), readSchema(file));
  const base = resolveReference({ schema: target, file });
  return {
    file: base.file,
    schema: {
      ...base.schema,
      ...own,
      properties: { ...asObject(base.schema.properties), ...asObject(own.properties) },
    },
  };
}

const child = (parent: SchemaInFile, schema: unknown): SchemaInFile =>
  resolveReference({ schema: asObject(schema), file: parent.file });

const alternatives = (node: SchemaInFile): readonly SchemaInFile[] =>
  asList(node.schema.oneOf).map((branch) => child(node, branch));

const freeNames = (node: SchemaInFile): readonly string[] => {
  const names = asList(child(node, node.schema.propertyNames).schema.enum).map(String);
  const properties = asObject(node.schema.properties);
  return names.length === 0 ? [UNKNOWN_KEY] : names.filter((name) => !(name in properties));
};

function requiredProperties(node: SchemaInFile): Record<string, unknown> {
  const properties = asObject(node.schema.properties);
  return Object.fromEntries(
    asList(node.schema.required).map((key) => [
      String(key),
      sampleOf(child(node, properties[String(key)])),
    ]),
  );
}

function sampleOf(node: SchemaInFile): unknown {
  const { schema } = node;
  const [branch] = alternatives(node);
  if (branch !== undefined) return sampleOf(branch);
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  switch (schema.type) {
    case "boolean":
      return false;
    case "integer":
    case "number":
      return schema.minimum ?? 1;
    case "array":
      return [sampleOf(child(node, schema.items))];
    case "object":
      return requiredProperties(node);
    default:
      return textFor(schema);
  }
}

function textFor(schema: Schema): string {
  if (schema.format === "uri") return "https://example.com/a";
  const pattern = new RegExp(String(schema.pattern ?? ""), "u");
  return [...TEXTS, CHECK_OFF_REASON].find((text) => pattern.test(text)) ?? "";
}

const limitsOf = ({ minimum, maximum }: Schema): readonly number[] =>
  [minimum, maximum].flatMap((limit) =>
    typeof limit === "number" ? [limit - 1, limit, limit + 1] : [],
  );

const listsOf = (node: SchemaInFile): readonly unknown[] => {
  if (node.schema.type !== "array") return [];
  const item = child(node, node.schema.items);
  const sample = sampleOf(item);
  return [
    [sample, sample],
    [sample, BLANK_TEXT],
    ...padded(sample).map((text) => [sample, text]),
    ...valuesOf(item).map((value) => [value]),
  ];
};

const dependentProperties = (node: SchemaInFile, key: string) =>
  Object.entries(asObject(asObject(asObject(node.schema.dependentSchemas)[key]).properties)).map(
    ([name, schema]) => [name, child(node, schema)] as const,
  );

function objectsWith(node: SchemaInFile, key: string, schema: unknown): readonly unknown[] {
  const property = child(node, schema);
  const dependents = dependentProperties(node, key);
  const others = {
    ...requiredProperties(node),
    ...Object.fromEntries(dependents.map(([name, dependent]) => [name, sampleOf(dependent)])),
  };
  return [
    ...valuesOf(property).map((value) => ({ ...others, [key]: value })),
    ...dependents.flatMap(([name, dependent]) =>
      valuesOf(dependent).map((value) => ({
        ...others,
        [key]: sampleOf(property),
        [name]: value,
      })),
    ),
  ];
}

function objectsOf(node: SchemaInFile): readonly unknown[] {
  if (node.schema.type !== "object") return [];
  const required = requiredProperties(node);
  const { additionalProperties } = node.schema;
  const [firstFreeName = UNKNOWN_KEY, ...otherFreeNames] = freeNames(node);
  const properties = [
    ...Object.entries(asObject(node.schema.properties)),
    [firstFreeName, additionalProperties] as const,
  ];
  const sampleOfFree = sampleOf(child(node, additionalProperties));
  const incomplete = Object.keys(required).map((missing) =>
    Object.fromEntries(Object.entries(required).filter(([key]) => key !== missing)),
  );
  return [
    required,
    { ...required, [UNKNOWN_KEY]: 1 },
    ...incomplete,
    ...otherFreeNames.map((key) => ({ ...required, [key]: sampleOfFree })),
    ...properties.flatMap(([key, schema]) => objectsWith(node, key, schema)),
  ];
}

function valuesOf(node: SchemaInFile): readonly unknown[] {
  const { schema } = node;
  const accepted = [sampleOf(node), ...asList(schema.enum)];
  return [
    ...VALUES_OF_EVERY_TYPE,
    ...TEXTS,
    BLANK_TEXT,
    ...accepted,
    ...accepted.flatMap(padded),
    ...limitsOf(schema),
    ...listsOf(node),
    ...objectsOf(node),
    ...alternatives(node).flatMap(valuesOf),
  ];
}

export const documentsFor = (source: SchemaInFile): readonly unknown[] => valuesOf(source);

export function namedProperties({ schema, file }: SchemaInFile): readonly string[] {
  const collect = (value: unknown): readonly string[] =>
    Array.isArray(value)
      ? value.flatMap(collect)
      : Object.entries(asObject(value)).flatMap(([key, entry]) => [
          ...(key === "properties" ? Object.keys(asObject(entry)) : []),
          ...collect(entry),
        ]);
  const siblings = JSON.stringify(schema).match(/(?<="\$ref":"\.\/)[^"#]+/gu) ?? [];
  return [
    ...collect(schema),
    ...siblings.flatMap((name) => {
      const sibling = path.join(path.dirname(file), name);
      return namedProperties({ schema: readSchema(sibling), file: sibling });
    }),
  ];
}

export function keysOfDocument(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(keysOfDocument);
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, entry]) => [key, ...keysOfDocument(entry)]);
}
