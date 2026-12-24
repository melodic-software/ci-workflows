import { isPlainObject, type StaticAnalysisMode } from "#shared/kernel/index.ts";

import type { Rejection } from "./types.ts";

export const STATIC_ANALYSIS_MODES: readonly StaticAnalysisMode[] = [
  "auto",
  "enforcing",
  "advisory",
];

export class ConfigValidationError extends Error {
  readonly rejections: readonly Rejection[];

  constructor(rejections: readonly Rejection[], message?: string) {
    const summary =
      message ??
      `Automation configuration invalid (${rejections.length} rejection(s)): ${rejections.map((r) => `${r.path}: ${r.message}`).join("; ")}`;
    super(summary);
    this.name = "ConfigValidationError";
    this.rejections = rejections;
  }
}

export { isPlainObject };

export const unknownKeyMessage = (label: string, key: string, hint?: string): string =>
  `Unknown ${label} "${key}"${hint === undefined ? "" : ` (${hint})`}. Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file`;

export function rejectUnknownKeys(
  raw: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  pathPrefix: string,
  rejections: Rejection[],
  label = "configuration property",
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      rejections.push({
        path: `${pathPrefix}.${key}`,
        message: unknownKeyMessage(label, key),
        code: "unknown-property",
      });
    }
  }
}

export function readOptionalBoolean(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): boolean | undefined {
  const value = obj[key];
  return value === undefined ? undefined : readBoolean(value, `${pathPrefix}.${key}`, rejections);
}

export function readOptionalString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): string | undefined {
  return readShapedText(obj[key], `${pathPrefix}.${key}`, NON_EMPTY_TEXT, rejections)?.trim();
}

export const DEFAULT_THEN_APPLIES = "deleting the setting, because the default then applies";

export const ENTRY_IN_USE = "a placeholder, or deleting an entry that is in use";

interface EnumSpec<T extends string> {
  readonly allowed: readonly T[];
  readonly label: string;
  readonly otherFix?: string;
  readonly notAFix: string;
}

const MAY_HOLD_A_SECRET =
  /^(?:\$$|secrets\b|execution\.mcpServers\b(?!\[\d+\]\.(?:name|transport)$))/u;

export function describeFound(value: unknown, path: string): string {
  if (value === undefined) return "nothing";
  if (Array.isArray(value)) return `a list with ${value.length} item(s)`;
  if (isPlainObject(value)) return `an object with ${Object.keys(value).length} key(s)`;
  return MAY_HOLD_A_SECRET.test(path)
    ? "a value that is hidden because it may be a secret"
    : JSON.stringify(value);
}

interface BrokenRule {
  readonly expected: string;
  readonly fix: string;
  readonly notAFix: string;
  readonly code: string;
}

export function rejectFound(
  value: unknown,
  path: string,
  { expected, fix, notAFix, code }: BrokenRule,
  rejections: Rejection[],
): undefined {
  rejections.push({
    path,
    message: `Expected ${expected}, found ${describeFound(value, path)}. Fix: ${fix}. Not a fix: ${notAFix}`,
    code,
  });
}

export function readEnumValue<T extends string>(
  value: unknown,
  path: string,
  spec: EnumSpec<T>,
  rejections: Rejection[],
): T | undefined {
  const known = spec.allowed.find((item) => item === value);
  if (known === undefined) {
    const otherFix = spec.otherFix === undefined ? "" : `, or ${spec.otherFix}`;
    rejections.push({
      path,
      message: `Invalid ${spec.label}: found ${describeFound(value, path)}. Fix: use one of ${spec.allowed.join(", ")}${otherFix}. Not a fix: ${spec.notAFix}`,
      code: "invalid-enum",
    });
  }
  return known;
}

export function readOptionalEnumValue<T extends string>(
  value: unknown,
  path: string,
  spec: EnumSpec<T>,
  rejections: Rejection[],
): T | undefined {
  return value === undefined ? undefined : readEnumValue(value, path, spec, rejections);
}

export function acceptsObject(
  value: unknown,
  path: string,
  label: string,
  rejections: Rejection[],
): value is Readonly<Record<string, unknown>> {
  if (isPlainObject(value)) return true;
  rejectFound(
    value,
    path,
    {
      expected: `${label} to be an object`,
      fix: "write its settings in braces, as schemas/v1/automation.schema.json in melodic-software/ci-workflows names them",
      notAFix: "deleting it, because none of its settings then apply",
      code: "invalid-object",
    },
    rejections,
  );
  return false;
}

export const readObject = (
  value: unknown,
  path: string,
  label: string,
  rejections: Rejection[],
): Readonly<Record<string, unknown>> | undefined =>
  acceptsObject(value, path, label, rejections) ? value : undefined;

export function acceptsList(
  value: unknown,
  path: string,
  items: string,
  rejections: Rejection[],
): value is readonly unknown[] {
  if (Array.isArray(value)) return true;
  rejectFound(
    value,
    path,
    {
      expected: `a list of ${items}`,
      fix: "write one object for each inside one pair of square brackets",
      notAFix: DEFAULT_THEN_APPLIES,
      code: "invalid-array",
    },
    rejections,
  );
  return false;
}

export type FieldReader<T> = (
  value: unknown,
  path: string,
  rejections: Rejection[],
) => T | undefined;

export type FieldReaders<T> = {
  readonly [K in keyof T]-?: FieldReader<NonNullable<T[K]>>;
};

export const readWhen =
  <T>(accepts: (value: unknown) => value is T, rule: BrokenRule): FieldReader<T> =>
  (value, path, rejections) =>
    accepts(value) ? value : rejectFound(value, path, rule, rejections);

const booleanReader =
  (advice: string): FieldReader<boolean> =>
  (value, path, rejections) => {
    if (typeof value === "boolean") return value;
    rejections.push({
      path,
      message: `Expected true or false, found ${describeFound(value, path)}. ${advice}`,
      code: "invalid-boolean",
    });
    return undefined;
  };

export const readBoolean = booleanReader(
  `Fix: write true or false without quotes. Not a fix: ${DEFAULT_THEN_APPLIES}`,
);

export const readCheckSwitch = booleanReader(
  "Fix: write true without quotes, and correct what the check reports. Not a fix: false without its reason",
);

export const readOneOf = <T extends string>(allowed: readonly T[]): FieldReader<T> =>
  readWhen((value): value is T => allowed.some((item) => item === value), {
    expected: allowed.map((item) => `"${item}"`).join(" or "),
    fix: "use one of these values",
    notAFix: DEFAULT_THEN_APPLIES,
    code: "invalid-enum",
  });

export function parseSection<T extends object>(
  raw: unknown,
  path: string,
  readers: FieldReaders<T>,
  unknownMessage: (key: string) => string,
  rejections: Rejection[],
): T | undefined {
  if (raw === undefined) return undefined;
  if (!acceptsObject(raw, path, path, rejections)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const fieldPath = `${path}.${key}`;
    if (!Object.hasOwn(readers, key)) {
      rejections.push({ path: fieldPath, message: unknownMessage(key), code: "unknown-property" });
      continue;
    }
    const parsed = readers[key as keyof T](value, fieldPath, rejections);
    if (parsed !== undefined) out[key] = parsed;
  }
  return out as T;
}

interface IntegerRange {
  readonly min: number;
  readonly max?: number;
}

export const NUMBER_IN_RANGE = {
  fix: "use a number in that range",
  notAFix: DEFAULT_THEN_APPLIES,
};

export const readInteger = ({ min, max }: IntegerRange): FieldReader<number> =>
  readWhen(
    (value): value is number =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= min &&
      value <= (max ?? value),
    {
      ...NUMBER_IN_RANGE,
      expected: `a whole number ${max === undefined ? `of ${min} or more` : `from ${min} to ${max}`}`,
      code: "invalid-integer",
    },
  );

export function readOptionalInteger(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  range: IntegerRange,
): number | undefined {
  const value = obj[key];
  return value === undefined
    ? undefined
    : readInteger(range)(value, `${pathPrefix}.${key}`, rejections);
}

export const isNonBlankString = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

export const isAddress = (value: unknown): value is string =>
  typeof value === "string" && !/\s/u.test(value) && URL.canParse(value);

export interface TextShape {
  readonly pattern: RegExp;
  readonly description: string;
}

export const KEBAB_CASE: TextShape = {
  pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u,
  description: "lower-case words joined by single hyphens",
};

export const NON_EMPTY_TEXT: TextShape = {
  pattern: /\S/u,
  description: "text with at least one character that is not a space",
};

export function readRequiredText(
  value: unknown,
  path: string,
  { pattern, description }: TextShape,
  notAFix: string,
  rejections: Rejection[],
): string | undefined {
  if (typeof value === "string" && pattern.test(value)) return value;
  return rejectFound(
    value,
    path,
    { expected: description, fix: "write it in that form", notAFix, code: "invalid-string" },
    rejections,
  );
}

export function readShapedText(
  value: unknown,
  path: string,
  shape: TextShape,
  rejections: Rejection[],
): string | undefined {
  return value === undefined
    ? undefined
    : readRequiredText(value, path, shape, DEFAULT_THEN_APPLIES, rejections);
}

interface ListRules {
  readonly minItems?: number;
  readonly mayRepeat?: boolean;
  readonly item?: TextShape;
}

export const COMMAND_RULES: ListRules = { minItems: 1, mayRepeat: true };

export function readOptionalStringArray(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  rules?: ListRules,
): readonly string[] | undefined {
  const value = obj[key];
  return value === undefined
    ? undefined
    : readStringArray(value, `${pathPrefix}.${key}`, rejections, rules);
}

export const LIST_OF_TEXTS = {
  expected: "a list of texts",
  fix: "write each item as text inside one pair of square brackets",
  notAFix: DEFAULT_THEN_APPLIES,
  code: "invalid-string-array",
};

export const repeatedItemMessage = (item: unknown, path: string): string =>
  `${describeFound(item, path)} is already in the list. Fix: delete one of the two. Not a fix: another spelling of the same item`;

export function readStringArray(
  value: unknown,
  path: string,
  rejections: Rejection[],
  { minItems = 0, mayRepeat = false, item: itemShape }: ListRules = {},
): readonly string[] | undefined {
  const reject = (at: string, message: string, code: string): undefined => {
    rejections.push({ path: at, message, code });
    return undefined;
  };
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return rejectFound(value, path, LIST_OF_TEXTS, rejections);
  }
  if (value.length < minItems) {
    return reject(
      path,
      "Expected at least one item, found an empty list. Fix: add an item, or delete the setting if it is optional. Not a fix: an item that names nothing",
      "invalid-string-array",
    );
  }
  const blank = value.findIndex((item) => !isNonBlankString(item));
  if (blank >= 0) {
    return reject(
      `${path}[${blank}]`,
      "Expected text, found an empty item. Fix: write the missing text, or delete the item. Not a fix: a placeholder",
      "invalid-string",
    );
  }
  const repeated = value.findIndex((item, index) => value.indexOf(item) !== index);
  if (!mayRepeat && repeated >= 0) {
    const at = `${path}[${repeated}]`;
    return reject(at, repeatedItemMessage(value[repeated], at), "duplicate-items");
  }
  return itemShape === undefined
    ? value.map((item) => item.trim())
    : value.flatMap(
        (item, index) =>
          readRequiredText(item, `${path}[${index}]`, itemShape, ENTRY_IN_USE, rejections) ?? [],
      );
}

export function readEnumList<T extends string>(
  value: unknown,
  path: string,
  spec: EnumSpec<T>,
  rejections: Rejection[],
): readonly T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || new Set(value).size !== value.length) {
    return rejectFound(
      value,
      path,
      {
        expected: `a list that names each ${spec.label} once`,
        fix: `list any of ${spec.allowed.join(", ")} in square brackets`,
        notAFix: spec.notAFix,
        code: "invalid-array",
      },
      rejections,
    );
  }
  return value.flatMap(
    (item, index) => readEnumValue(item, `${path}[${index}]`, spec, rejections) ?? [],
  );
}

export function requireSchemaVersion(value: unknown, rejections: Rejection[]): void {
  if (value === 1) return;
  rejections.push({
    path: "schemaVersion",
    message: `Expected "schemaVersion": 1, found ${describeFound(value, "schemaVersion")}. Fix: write the file as schemas/v1/automation.schema.json in melodic-software/ci-workflows describes and set "schemaVersion": 1. Not a fix: changing only the number while other settings follow another version`,
    code: "invalid-schema-version",
  });
}

export function validateRawRootObject(
  raw: unknown,
  rejections: Rejection[],
): raw is Readonly<Record<string, unknown>> {
  if (isPlainObject(raw)) return true;
  rejectFound(
    raw,
    "$",
    {
      expected: "the file to hold one JSON object",
      fix: "write every setting inside one pair of braces, as schemas/v1/automation.schema.json in melodic-software/ci-workflows names them",
      notAFix: "an empty pair of braces, because schemaVersion is required",
      code: "invalid-root",
    },
    rejections,
  );
  return false;
}
