/**
 * Pure Result constructors and domain boundary error classes.
 * Zero Node builtins, zero I/O, 100% erasable TypeScript.
 */

import { FAILURE_CLASSES, type FailureClass } from "./domain-values.ts";
import type { FailureDetail, Result } from "./types.ts";

export { FAILURE_CLASSES };

export const FAILURE_CLASS_SET: ReadonlySet<FailureClass> = Object.freeze(
  new Set<FailureClass>(FAILURE_CLASSES),
);

export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return Object.freeze({ ok: true as const, value });
}

export function err(detail: {
  readonly code: FailureClass;
  readonly message: string;
  readonly retryable?: boolean | undefined;
}): { readonly ok: false; readonly error: FailureDetail } {
  const code: FailureClass = FAILURE_CLASS_SET.has(detail.code)
    ? detail.code
    : "other";
  return Object.freeze({
    ok: false as const,
    error: Object.freeze({
      code,
      message: detail.message,
      retryable: Boolean(detail.retryable),
    }),
  });
}

export class SoundnessViolationError extends Error {
  readonly invariant: string;
  readonly exitCode: number;

  constructor(invariant: string, message: string) {
    super(`soundness violation [${invariant}]: ${message}`);
    this.name = "SoundnessViolationError";
    this.invariant = invariant;
    this.exitCode = 2;
  }
}

export class BoundaryParseError extends Error {
  readonly boundary: string;
  readonly field: string;

  constructor(boundaryOrMessage: string, field?: string, message?: string) {
    const resolvedBoundary = field !== undefined ? boundaryOrMessage : "input";
    const resolvedField = field ?? "payload";
    const resolvedMessage = message ?? boundaryOrMessage;
    super(
      `boundary parse failure [${resolvedBoundary}:${resolvedField}]: ${resolvedMessage}`,
    );
    this.name = "BoundaryParseError";
    this.boundary = resolvedBoundary;
    this.field = resolvedField;
  }
}

export class SecurityGuardError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SecurityGuardError";
    this.code = code;
  }
}

export type { FailureClass, FailureDetail, Result };
