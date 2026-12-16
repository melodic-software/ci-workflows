/**
 * Shared pure boundary-parsing helpers for canonical telemetry records.
 * Zero Node builtins, zero I/O.
 */

import { BoundaryParseError } from "./pr-types.ts";
import type {
  CanonicalTranscriptUsage,
  ChangeRef,
  DeepLink,
  RunRef,
  WorkItemRef,
} from "./telemetry-types.ts";

export const TRACEPARENT_RE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
export const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
export const SHA256_RE = /^[0-9a-f]{64}$/u;

export function isRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function failParse(
  boundary: string,
  field: string,
  message: string,
): never {
  throw new BoundaryParseError(boundary, field, message);
}

export function reqStr(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  boundary: string,
  allowEmpty = false,
): string {
  const val = obj[key];
  if (typeof val !== "string" || (!allowEmpty && val.trim().length === 0)) {
    failParse(boundary, key, "expected non-empty string");
  }
  return val;
}

export function reqInt(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  boundary: string,
  min = 0,
): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
    failParse(boundary, key, `expected integer >= ${min}`);
  }
  return val;
}

export function reqEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  boundary: string,
  field: string,
): T {
  if (
    typeof raw !== "string" ||
    !(allowed as readonly string[]).includes(raw)
  ) {
    failParse(boundary, field, `invalid value ${JSON.stringify(raw)}`);
  }
  return raw as T;
}

export function parseWorkItemRef(raw: unknown, boundary: string): WorkItemRef {
  if (!isRecord(raw)) failParse(boundary, "workItemRef", "expected object");
  return Object.freeze({
    provider: reqStr(raw, "provider", boundary),
    id: reqStr(raw, "id", boundary),
    url: reqStr(raw, "url", boundary),
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
  });
}

export function parseChangeRef(raw: unknown, boundary: string): ChangeRef {
  if (!isRecord(raw)) failParse(boundary, "changeRef", "expected object");
  const headSha = reqStr(raw, "headSha", boundary);
  if (!GIT_SHA_RE.test(headSha)) {
    failParse(
      boundary,
      "changeRef.headSha",
      "expected 40-char lowercase git SHA",
    );
  }
  return Object.freeze({
    provider: reqStr(raw, "provider", boundary),
    id: reqStr(raw, "id", boundary),
    url: reqStr(raw, "url", boundary),
    headSha,
  });
}

export function parseRunRef(raw: unknown, boundary: string): RunRef {
  if (!isRecord(raw)) failParse(boundary, "runRef", "expected object");
  return Object.freeze({
    id: reqStr(raw, "id", boundary),
    url: reqStr(raw, "url", boundary),
    runner: reqStr(raw, "runner", boundary),
    attempt: reqInt(raw, "attempt", boundary, 1),
  });
}

export function parseDeepLinks(
  raw: unknown,
  boundary: string,
  field: string,
): readonly DeepLink[] {
  if (!Array.isArray(raw)) failParse(boundary, field, "expected array");
  return Object.freeze(
    raw.map((entry, idx) => {
      if (!isRecord(entry)) {
        failParse(boundary, `${field}[${idx}]`, "expected object");
      }
      return Object.freeze({
        label: reqStr(entry, "label", boundary),
        url: reqStr(entry, "url", boundary),
      });
    }),
  );
}

export function parseUsageCounts(
  raw: unknown,
  boundary: string,
): CanonicalTranscriptUsage {
  if (!isRecord(raw)) failParse(boundary, "usage", "expected object");
  return Object.freeze({
    inputTokens: reqInt(raw, "inputTokens", boundary, 0),
    outputTokens: reqInt(raw, "outputTokens", boundary, 0),
    cacheReadTokens: reqInt(raw, "cacheReadTokens", boundary, 0),
    cacheWriteTokens: reqInt(raw, "cacheWriteTokens", boundary, 0),
    reasoningTokens: reqInt(raw, "reasoningTokens", boundary, 0),
  });
}
