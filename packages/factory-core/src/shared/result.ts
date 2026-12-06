import type { FailureClass, FailureDetail, Result } from "./types.ts";

export const FAILURE_CLASSES: ReadonlySet<FailureClass> = Object.freeze(
  new Set<FailureClass>([
    "rate-limit",
    "credit-stop",
    "auth",
    "timeout",
    "max-turns",
    "credential-stop",
    "policy-denied",
    "infra",
    "other",
  ]),
);

/**
 * Construct a success Result.
 */
export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return Object.freeze({ ok: true as const, value });
}

/**
 * Construct a typed failure Result.
 */
export function err(detail: {
  readonly code: FailureClass;
  readonly message: string;
  readonly retryable?: boolean;
}): { readonly ok: false; readonly error: FailureDetail } {
  const code: FailureClass = FAILURE_CLASSES.has(detail.code)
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

export type { FailureClass, FailureDetail, Result };
