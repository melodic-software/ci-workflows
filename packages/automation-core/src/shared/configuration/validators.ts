import { isPlainObject, type StaticAnalysisMode } from "#shared/kernel/index.ts";

import type { Rejection } from "./types.ts";

export const STATIC_ANALYSIS_MODES: ReadonlySet<StaticAnalysisMode> = new Set<StaticAnalysisMode>([
  "auto",
  "enforcing",
  "advisory",
]);

/** Structured error thrown by strict configuration loading when validation rejects input. */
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
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected boolean value",
      code: "invalid-boolean",
    });
    return undefined;
  }
  return value;
}

export function readOptionalString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected non-empty string",
      code: "invalid-string",
    });
    return undefined;
  }
  return value.trim();
}

export function readOptionalEnum<T extends string>(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  spec: { readonly allowed: ReadonlySet<T>; readonly message: string },
  rejections: Rejection[],
): T | undefined {
  const value = readOptionalString(obj, key, pathPrefix, rejections);
  if (value === undefined) return undefined;
  if (spec.allowed.has(value as T)) return value as T;
  rejections.push({
    path: `${pathPrefix}.${key}`,
    message: spec.message,
    code: "invalid-enum",
  });
  return undefined;
}

export const DEFAULT_THEN_APPLIES = "deleting the setting, because the default then applies";

interface EnumSpec<T extends string> {
  readonly allowed: readonly T[];
  readonly label: string;
  readonly notAFix: string;
}

const describeFound = (value: unknown): string =>
  value === undefined ? "nothing" : JSON.stringify(value);

export function readEnumValue<T extends string>(
  value: unknown,
  path: string,
  spec: EnumSpec<T>,
  rejections: Rejection[],
): T | undefined {
  const known = spec.allowed.find((item) => item === value);
  if (known === undefined) {
    rejections.push({
      path,
      message: `Invalid ${spec.label}: found ${describeFound(value)}. Fix: use one of ${spec.allowed.join(", ")}. Not a fix: ${spec.notAFix}`,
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

export function readObject(
  value: unknown,
  path: string,
  label: string,
  rejections: Rejection[],
): Readonly<Record<string, unknown>> | undefined {
  if (isPlainObject(value)) return value;
  const found = Array.isArray(value) ? "a list" : describeFound(value);
  rejections.push({
    path,
    message: `Expected ${label} to be an object, found ${found}. Fix: write its settings in braces, as schemas/v1/automation.schema.json in melodic-software/ci-workflows names them. Not a fix: deleting it, because none of its settings then apply`,
    code: "invalid-object",
  });
  return undefined;
}

type FieldReader<T> = (value: unknown, path: string, rejections: Rejection[]) => T | undefined;

export type FieldReaders<T> = {
  readonly [K in keyof T]-?: FieldReader<NonNullable<T[K]>>;
};

export const readWhen =
  <T>(accepts: (value: unknown) => value is T, message: string, code: string): FieldReader<T> =>
  (value, path, rejections) => {
    if (accepts(value)) return value;
    rejections.push({ path, message, code });
    return undefined;
  };

export const readBoolean = readWhen(
  (value) => typeof value === "boolean",
  "Expected boolean value",
  "invalid-boolean",
);

export const readOneOf = <T extends string>(
  allowed: readonly T[],
  message = `Expected ${allowed.map((item) => `"${item}"`).join(" or ")}`,
): FieldReader<T> =>
  readWhen((value): value is T => allowed.some((item) => item === value), message, "invalid-enum");

/** Parse a section field by field, in the order of the document, and reject keys without a reader. */
export function parseSection<T extends object>(
  raw: unknown,
  path: string,
  readers: FieldReaders<T>,
  unknownMessage: (key: string) => string,
  rejections: Rejection[],
): T | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    rejections.push({
      path,
      message: `Expected ${path} to be an object`,
      code: "invalid-object",
    });
    return undefined;
  }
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

export function readOptionalPositiveInt(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  min = 0,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: `Expected integer >= ${min}`,
      code: "invalid-integer",
    });
    return undefined;
  }
  return value;
}

export function readOptionalStringArray(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  message = "Expected array of strings",
): readonly string[] | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message,
      code: "invalid-string-array",
    });
    return undefined;
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function requireSchemaVersion(value: unknown, rejections: Rejection[]): void {
  if (value === 1) return;
  rejections.push({
    path: "schemaVersion",
    message: `Expected "schemaVersion": 1, found ${describeFound(value)}. Fix: write the file as schemas/v1/automation.schema.json in melodic-software/ci-workflows describes and set "schemaVersion": 1. Not a fix: changing only the number while other settings follow another version`,
    code: "invalid-schema-version",
  });
}

/** Validate top-level JSON structure and allowed schema keys + `^x-` extensions. */
export function validateRawRootObject(
  raw: unknown,
  rejections: Rejection[],
): raw is Readonly<Record<string, unknown>> {
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "$",
      message: "Configuration root must be a JSON object",
      code: "invalid-root",
    });
    return false;
  }
  return true;
}
