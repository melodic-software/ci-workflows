/**
 * SSRF-guarded OTLP HTTP telemetry exporter with clean domain error reporting.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const DEFAULT_EXPORT_TIMEOUT_MS = 5_000;
const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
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

export interface OtlpLookupAddress {
  readonly address: string;
  readonly family: number;
}

export type OtlpLookupFn = (
  hostname: string,
) => Promise<readonly OtlpLookupAddress[]>;

export type OtlpFetchFn = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal: AbortSignal;
    readonly redirect: "error";
  },
) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface ExportOtlpOptions {
  readonly endpoint: string;
  readonly payload: unknown;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly fetchFn?: OtlpFetchFn | undefined;
  readonly lookupFn?: OtlpLookupFn | undefined;
}

function normalizeHost(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "")
    .toLowerCase();
}

function isExplicitLocalLoopbackHost(bareHost: string): boolean {
  return (
    bareHost === "localhost" || bareHost === "127.0.0.1" || bareHost === "::1"
  );
}

function parseIpv4Octets(
  address: string,
): readonly [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) {
      return null;
    }
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function parseIpv6Hextets(address: string): readonly number[] | null {
  const withoutZone = address.split("%")[0] ?? "";
  const doubleColonParts = withoutZone.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }
  const parseSide = (side: string): number[] | null => {
    if (side === "") {
      return [];
    }
    const rawGroups = side.split(":");
    const groups: number[] = [];
    for (let index = 0; index < rawGroups.length; index += 1) {
      const group = rawGroups[index] ?? "";
      if (group.includes(".")) {
        if (index !== rawGroups.length - 1) {
          return null;
        }
        const octets = parseIpv4Octets(group);
        if (octets === null) {
          return null;
        }
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(group)) {
          return null;
        }
        groups.push(Number.parseInt(group, 16));
      }
    }
    return groups;
  };

  const head = parseSide(doubleColonParts[0] ?? "");
  if (head === null) {
    return null;
  }
  if (doubleColonParts.length === 1) {
    return head.length === 8 ? head : null;
  }
  const tail = parseSide(doubleColonParts[1] ?? "");
  if (tail === null || head.length + tail.length >= 8) {
    return null;
  }
  const missingZeros = 8 - head.length - tail.length;
  return [...head, ...Array.from({ length: missingZeros }, () => 0), ...tail];
}

function isBlockedIpv4(
  octets: readonly [number, number, number, number],
  allowExplicitLoopback: boolean,
): boolean {
  const [a, b, c, d] = octets;
  if (allowExplicitLoopback && a === 127 && b === 0 && c === 0 && d === 1) {
    return false;
  }
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 0 && c === 0) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  return a >= 224;
}

function isBlockedIpv6(
  hextets: readonly number[],
  allowExplicitLoopback: boolean,
): boolean {
  const h0 = hextets[0] ?? 0;
  const h1 = hextets[1] ?? 0;
  const h2 = hextets[2] ?? 0;
  const h3 = hextets[3] ?? 0;
  const h4 = hextets[4] ?? 0;
  const h5 = hextets[5] ?? 0;
  const h6 = hextets[6] ?? 0;
  const h7 = hextets[7] ?? 0;

  const isAllZeroPrefix =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
  if (isAllZeroPrefix && h5 === 0 && h6 === 0 && h7 === 0) {
    return true;
  }
  if (isAllZeroPrefix && h5 === 0 && h6 === 0 && h7 === 1) {
    return !allowExplicitLoopback;
  }
  if (isAllZeroPrefix && (h5 === 0xffff || h5 === 0)) {
    return true;
  }
  if (h0 === 0x0064 && h1 === 0xff9b && (h2 === 0 || h2 === 1)) {
    return true;
  }
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }
  return (h0 & 0xff00) === 0xff00;
}

function isBlockedIpAddress(
  rawIp: string,
  allowExplicitLoopback: boolean,
): boolean {
  const bare = normalizeHost(rawIp);
  const ipVersion = isIP(bare);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(bare);
    return octets === null
      ? true
      : isBlockedIpv4(octets, allowExplicitLoopback);
  }
  if (ipVersion === 6) {
    const hextets = parseIpv6Hextets(bare);
    return hextets === null
      ? true
      : isBlockedIpv6(hextets, allowExplicitLoopback);
  }
  return true;
}

function isBlockedHostname(
  bareHost: string,
  allowExplicitLoopback: boolean,
): boolean {
  if (bareHost === "" || BLOCKED_METADATA_HOSTS.has(bareHost)) {
    return true;
  }
  if (bareHost === "localhost") {
    return !allowExplicitLoopback;
  }
  if (bareHost.endsWith(".localhost")) {
    return true;
  }
  if (isIP(bareHost) !== 0) {
    return isBlockedIpAddress(bareHost, allowExplicitLoopback);
  }
  return false;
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
  const allowLocal = options?.allowInsecureLocalHttp === true;
  const bareHost = normalizeHost(parsed.hostname);
  if (isBlockedHostname(bareHost, allowLocal)) {
    throw new OtlpEndpointError(
      "OTLP_ENDPOINT_SSRF_BLOCKED",
      `OTLP endpoint host "${bareHost}" is blocked`,
    );
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (
    allowLocal &&
    parsed.protocol === "http:" &&
    isExplicitLocalLoopbackHost(bareHost)
  ) {
    return parsed;
  }
  throw new OtlpEndpointError(
    "OTLP_ENDPOINT_SCHEME_INVALID",
    "OTLP endpoint must use https",
  );
}

/** Validates an OTLP endpoint URL and verifies every DNS-resolved IP against SSRF blocklists. */
export async function resolveAndValidateOtlpEndpoint(
  rawEndpoint: string,
  options?: ValidateOtlpEndpointOptions & {
    readonly lookupFn?: OtlpLookupFn | undefined;
  },
): Promise<URL> {
  const endpointUrl = validateOtlpEndpoint(rawEndpoint, options);
  const bareHost = normalizeHost(endpointUrl.hostname);
  if (isIP(bareHost) !== 0) {
    return endpointUrl;
  }
  const allowLocal =
    options?.allowInsecureLocalHttp === true && bareHost === "localhost";
  const lookupFn: OtlpLookupFn =
    options?.lookupFn ??
    ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
  let records: readonly OtlpLookupAddress[];
  try {
    records = await lookupFn(bareHost);
  } catch {
    throw new OtlpEndpointError(
      "OTLP_ENDPOINT_SSRF_BLOCKED",
      `OTLP endpoint host "${bareHost}" could not be resolved safely`,
    );
  }
  if (records.length === 0) {
    throw new OtlpEndpointError(
      "OTLP_ENDPOINT_SSRF_BLOCKED",
      `OTLP endpoint host "${bareHost}" resolved to no addresses`,
    );
  }
  for (const record of records) {
    if (isBlockedIpAddress(record.address, allowLocal)) {
      throw new OtlpEndpointError(
        "OTLP_ENDPOINT_SSRF_BLOCKED",
        `OTLP endpoint host "${bareHost}" resolved to blocked address "${record.address}"`,
      );
    }
  }
  return endpointUrl;
}

/** Exports an OTLP telemetry payload over HTTP POST with strict endpoint validation, DNS guard, and no redirects. */
export async function exportOtlpPayload(
  options: ExportOtlpOptions,
): Promise<{ readonly ok: boolean; readonly status: number }> {
  const endpointUrl = await resolveAndValidateOtlpEndpoint(options.endpoint, {
    allowInsecureLocalHttp: options.allowInsecureLocalHttp,
    lookupFn: options.lookupFn,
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
    redirect: "error",
  });
  return Object.freeze({ ok: response.ok, status: response.status });
}
