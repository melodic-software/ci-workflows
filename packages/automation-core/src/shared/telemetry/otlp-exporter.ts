/**
 * SSRF-guarded OTLP HTTP telemetry exporter with clean domain error reporting.
 */

import { isIP } from "node:net";

const DEFAULT_EXPORT_TIMEOUT_MS = 5_000;
const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "fd00:ec2::254",
]);

export class OtlpEndpointError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OtlpEndpointError";
    this.code = code;
  }
}

export interface ValidateOtlpEndpointOptions {
  readonly allowInsecureLocalHttp?: boolean | undefined;
}

export type OtlpFetchFn = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal: AbortSignal;
  },
) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface ExportOtlpOptions {
  readonly endpoint: string;
  readonly payload: unknown;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly fetchFn?: OtlpFetchFn | undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}

function isReservedNetworkIp(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (isIP(bare) === 0 || isLoopbackHost(bare)) {
    return false;
  }
  if (
    bare.startsWith("10.") ||
    bare.startsWith("192.168.") ||
    bare.startsWith("169.254.")
  ) {
    return true;
  }
  const match172 = /^172\.(\d{1,3})\./u.exec(bare);
  if (match172 !== null) {
    const second = Number(match172[1]);
    return second >= 16 && second <= 31;
  }
  return (
    bare.startsWith("fc") || bare.startsWith("fd") || bare.startsWith("fe80:")
  );
}

/** Validates an OTLP endpoint URL against SSRF, metadata IP, and plain-HTTP rules. */
export function validateOtlpEndpoint(
  rawEndpoint: string,
  options?: ValidateOtlpEndpointOptions,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new OtlpEndpointError(
      "OTLP_ENDPOINT_INVALID",
      "invalid OTLP endpoint URL",
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new OtlpEndpointError(
      "OTLP_ENDPOINT_CREDENTIALS_FORBIDDEN",
      "OTLP endpoint URL must not embed basic credentials",
    );
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(bareHost) || isReservedNetworkIp(bareHost)) {
    throw new OtlpEndpointError(
      "OTLP_ENDPOINT_SSRF_BLOCKED",
      `OTLP endpoint host "${bareHost}" is blocked`,
    );
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (
    options?.allowInsecureLocalHttp === true &&
    parsed.protocol === "http:" &&
    isLoopbackHost(bareHost)
  ) {
    return parsed;
  }
  throw new OtlpEndpointError(
    "OTLP_ENDPOINT_SCHEME_INVALID",
    "OTLP endpoint must use https",
  );
}

/** Exports an OTLP telemetry payload over HTTP POST with strict endpoint validation and timeout. */
export async function exportOtlpPayload(
  options: ExportOtlpOptions,
): Promise<{ readonly ok: boolean; readonly status: number }> {
  const endpointUrl = validateOtlpEndpoint(options.endpoint, {
    allowInsecureLocalHttp: options.allowInsecureLocalHttp,
  });
  const fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  const response = await fetchFn(endpointUrl.toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(options.payload),
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS),
  });
  return Object.freeze({ ok: response.ok, status: response.status });
}
