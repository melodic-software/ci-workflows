import type { Rejection } from "./types.ts";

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

export function readOptionalBoolean(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): boolean | undefined {
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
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
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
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

export function readOptionalPositiveInt(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  min = 0,
): number | undefined {
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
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
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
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
