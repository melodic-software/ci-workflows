/** @typedef {import("../types.js").FailureClass} FailureClass */
/** @typedef {import("../types.js").FailureDetail} FailureDetail */

/** @type {ReadonlySet<FailureClass>} */
export const FAILURE_CLASSES = Object.freeze(
  new Set(
    /** @type {readonly FailureClass[]} */ ([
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
  ),
);

/**
 * Construct a success Result.
 * @template T
 * @param {T} value
 * @returns {{ readonly ok: true; readonly value: T }}
 */
export function ok(value) {
  return Object.freeze({ ok: true, value });
}

/**
 * Construct a typed failure Result.
 * @param {{ readonly code: FailureClass; readonly message: string; readonly retryable?: boolean }} detail
 * @returns {{ readonly ok: false; readonly error: FailureDetail }}
 */
export function err(detail) {
  const code = FAILURE_CLASSES.has(detail.code) ? detail.code : "other";
  return Object.freeze({
    ok: false,
    error: Object.freeze({
      code,
      message: detail.message,
      retryable: Boolean(detail.retryable),
    }),
  });
}
