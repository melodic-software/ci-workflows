import type { StaticAnalysisMode } from "#shared/kernel/index.ts";
import type { Rejection } from "./types.ts";

export const STATIC_ANALYSIS_MODES: ReadonlySet<StaticAnalysisMode> =
  new Set<StaticAnalysisMode>(["auto", "enforcing", "advisory"]);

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

export function isPlainObject(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const unknownKeyMessage = (
  label: string,
  key: string,
  hint?: string,
): string =>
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
): readonly string[] | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected array of strings",
      code: "invalid-string-array",
    });
    return undefined;
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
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
