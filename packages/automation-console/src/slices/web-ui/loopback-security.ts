/**
 * Exclusive loopback binding, Host header DNS-rebinding defense, same-origin checks,
 * per-boot CSRF token validation, and bounded HTTP body reading for `web-ui`.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";

export const ALLOWED_LOOPBACK_HOSTS = Object.freeze([
  "127.0.0.1",
  "::1",
] as const);
export const CONSOLE_TOKEN_HEADER = "x-console-token";

/**
 * Validate that the bind host is strictly IPv4 `127.0.0.1` or IPv6 `::1` loopback.
 */
export function assertLoopbackHost(host: string): void {
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new RangeError(
      `Web UI must bind strictly to 127.0.0.1 or ::1 (refused host "${host}")`,
    );
  }
}

/**
 * Format a loopback HTTP base URL for IPv4 `127.0.0.1` or IPv6 `::1`.
 */
export function formatLoopbackUrl(host: string, port: number): string {
  return host === "::1" ? `http://[::1]:${port}` : `http://${host}:${port}`;
}

/**
 * Validate the `Host` request header against expected loopback hostnames and exact listening port.
 */
export function isExpectedLoopbackHost(
  hostHeader: string | string[] | undefined,
  port: number | null,
): boolean {
  if (port === null || !Number.isInteger(port) || port <= 0) {
    return false;
  }
  if (typeof hostHeader !== "string") {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

/**
 * Validate `Origin` and `Sec-Fetch-Site` headers for same-origin loopback access.
 * Non-browser local callers that omit both headers pass; browser cross-site requests fail closed.
 */
export function isSameOriginRequest(
  headers: http.IncomingHttpHeaders,
  port: number,
): boolean {
  const rawOrigin = headers.origin;
  if (Array.isArray(rawOrigin)) return false;
  if (typeof rawOrigin === "string") {
    const origin = rawOrigin.trim().toLowerCase();
    const matchesLoopbackOrigin =
      origin === `http://127.0.0.1:${port}` ||
      origin === `http://localhost:${port}` ||
      origin === `http://[::1]:${port}`;
    if (!matchesLoopbackOrigin) {
      return false;
    }
  }

  const rawSite = headers["sec-fetch-site"];
  if (Array.isArray(rawSite)) return false;
  if (typeof rawSite === "string") {
    return rawSite.trim().toLowerCase() === "same-origin";
  }
  return true;
}

/**
 * Generate a cryptographically random per-boot CSRF token.
 */
export function generateBootCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time comparison of a candidate CSRF token against the per-boot expected token.
 */
export function verifyCsrfToken(expected: string, candidate: unknown): boolean {
  if (
    typeof candidate !== "string" ||
    candidate.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }
  return timingSafeEqual(sha256Digest(expected), sha256Digest(candidate));
}

/**
 * Extract the `X-Console-Token` header if supplied as a single string.
 */
export function readConsoleTokenHeader(headers: http.IncomingHttpHeaders): {
  readonly present: boolean;
  readonly validShape: boolean;
  readonly value?: string | undefined;
} {
  const raw = headers[CONSOLE_TOKEN_HEADER];
  if (raw === undefined) {
    return { present: false, validShape: true };
  }
  if (typeof raw !== "string") {
    return { present: true, validShape: false };
  }
  return { present: true, validShape: true, value: raw };
}

/**
 * Enforce same-origin headers and constant-time CSRF token validation.
 */
export function validateCsrfAndOrigin(
  headers: http.IncomingHttpHeaders,
  port: number,
  expectedToken: string,
  fallbackToken?: string | null,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 403; readonly error: string } {
  if (!isSameOriginRequest(headers, port)) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden (cross-origin request)",
    };
  }
  const headerToken = readConsoleTokenHeader(headers);
  if (headerToken.present) {
    if (
      !headerToken.validShape ||
      !verifyCsrfToken(expectedToken, headerToken.value)
    ) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden (invalid CSRF token)",
      };
    }
    return { ok: true };
  }
  if (!verifyCsrfToken(expectedToken, fallbackToken)) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden (missing or invalid CSRF token)",
    };
  }
  return { ok: true };
}

export type ReadBoundedBodyResult =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string };

/**
 * Read a request body up to `maxBytes` UTF-8 bytes without buffering oversized payloads.
 */
export function readBoundedBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<ReadBoundedBodyResult> {
  const rawLength = req.headers["content-length"];
  if (typeof rawLength === "string" && /^\d+$/u.test(rawLength.trim())) {
    if (Number(rawLength.trim()) > maxBytes) {
      req.resume();
      return Promise.resolve({
        ok: false,
        status: 413,
        error: "Payload Too Large",
      });
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const finish = (result: ReadBoundedBodyResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) {
        chunks.push(chunk);
      } else {
        req.resume();
        finish({ ok: false, status: 413, error: "Payload Too Large" });
      }
    });

    req.on("end", () => {
      if (size > maxBytes) {
        finish({ ok: false, status: 413, error: "Payload Too Large" });
        return;
      }
      finish({ ok: true, body: Buffer.concat(chunks).toString("utf8") });
    });

    req.on("error", () => {
      finish({ ok: false, status: 400, error: "Invalid request stream" });
    });
  });
}
