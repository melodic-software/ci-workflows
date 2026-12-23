/**
 * SSRF-guarded OTLP HTTP telemetry exporter with clean domain error reporting.
 */

import dns from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const DEFAULT_EXPORT_TIMEOUT_MS = 5_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);
/** Ports the Fetch standard refuses: https://fetch.spec.whatwg.org/#port-blocking */
const BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);
/** Headers that belong to the connection, so a caller's value is not sent. */
const CLIENT_OWNED_HEADERS = [
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
] as const;
const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "fd00:ec2::254",
]);

function buildBlockList(
  family: "ipv4" | "ipv6",
  subnets: readonly (readonly [network: string, prefix: number])[],
): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of subnets) {
    list.addSubnet(network, prefix, family);
  }
  return list;
}

const BLOCKED_IPV4 = buildBlockList("ipv4", [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
]);
const BLOCKED_IPV6 = buildBlockList("ipv6", [
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 47],
  ["100::", 64],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
]);
const LOOPBACK_IPV6 = buildBlockList("ipv6", [["::1", 128]]);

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

function isBlockedIpAddress(
  rawIp: string,
  allowExplicitLoopback: boolean,
): boolean {
  const bare = normalizeHost(rawIp);
  const ipVersion = isIP(bare);
  if (ipVersion === 4) {
    return (
      !(allowExplicitLoopback && bare === "127.0.0.1") &&
      BLOCKED_IPV4.check(bare, "ipv4")
    );
  }
  if (ipVersion === 6) {
    const address = bare.replace(/%.*$/u, "");
    return (
      !(allowExplicitLoopback && LOOPBACK_IPV6.check(address, "ipv6")) &&
      BLOCKED_IPV6.check(address, "ipv6")
    );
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
  const allowLocal = Boolean(options?.allowInsecureLocalHttp);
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

interface ResolveOtlpEndpointOptions extends ValidateOtlpEndpointOptions {
  readonly lookupFn?: OtlpLookupFn | undefined;
}

interface CheckedOtlpEndpoint {
  readonly url: URL;
  /** Empty when the URL names an IP address, which needs no lookup. */
  readonly addresses: readonly OtlpLookupAddress[];
}

function settleBefore<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
    work.then(resolve, reject);
  });
}

async function resolveCheckedEndpoint(
  rawEndpoint: string,
  options: ResolveOtlpEndpointOptions,
  signal?: AbortSignal,
): Promise<CheckedOtlpEndpoint> {
  const endpointUrl = validateOtlpEndpoint(rawEndpoint, options);
  const bareHost = normalizeHost(endpointUrl.hostname);
  if (isIP(bareHost) !== 0) {
    return { url: endpointUrl, addresses: [] };
  }
  const allowLocal =
    Boolean(options.allowInsecureLocalHttp) && bareHost === "localhost";
  const lookupFn: OtlpLookupFn =
    options.lookupFn ??
    ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
  let records: readonly OtlpLookupAddress[];
  try {
    const lookup = lookupFn(bareHost);
    records = await (signal ? settleBefore(lookup, signal) : lookup);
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
  return { url: endpointUrl, addresses: records };
}

/** Validates an OTLP endpoint URL and verifies every DNS-resolved IP against SSRF blocklists. */
export async function resolveAndValidateOtlpEndpoint(
  rawEndpoint: string,
  options?: ResolveOtlpEndpointOptions,
): Promise<URL> {
  return (await resolveCheckedEndpoint(rawEndpoint, options ?? {})).url;
}

/** Answers for the endpoint host with its checked addresses. Any other host, such as a proxy, resolves as usual. */
function lookupChecked({
  url,
  addresses,
}: CheckedOtlpEndpoint): LookupFunction {
  const endpointHost = normalizeHost(url.hostname);
  return (hostname, options, callback) => {
    const [first] = addresses;
    if (first === undefined || normalizeHost(hostname) !== endpointHost) {
      dns.lookup(hostname, options, callback);
    } else if (options.all) {
      callback(null, [...addresses]);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

/** Trims, joins and rejects header values the way `fetch` does. */
function toRequestHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const normalized = new Headers(headers);
  for (const name of CLIENT_OWNED_HEADERS) {
    normalized.delete(name);
  }
  if (!normalized.has("user-agent")) {
    normalized.set("user-agent", "node");
  }
  return Object.fromEntries(normalized);
}

/** Sends the request with `node:http`, because `fetch` cannot be given the address to connect to. */
function sendToChecked(endpoint: CheckedOtlpEndpoint): OtlpFetchFn {
  const send = endpoint.url.protocol === "https:" ? httpsRequest : httpRequest;
  return async (url, { method, headers, body, signal }) => {
    if (BLOCKED_PORTS.has(Number(endpoint.url.port))) {
      throw new OtlpEndpointError(
        "OTLP_EXPORT_FAILED",
        `OTLP endpoint port ${endpoint.url.port} is blocked`,
      );
    }
    const requestOptions = {
      method,
      headers: toRequestHeaders(headers),
      signal,
      lookup: lookupChecked(endpoint),
    };
    const status = await new Promise<number>((resolve, reject) => {
      const request = send(url, requestOptions, (response) => {
        response.on("error", () => undefined).resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", (cause) => {
        reject(
          signal.aborted
            ? signal.reason
            : new Error("OTLP export request failed", { cause }),
        );
      });
      request.on("close", () => {
        reject(new Error("OTLP export request closed without a response"));
      });
      request.end(body === undefined ? undefined : Buffer.from(body));
    });
    if (REDIRECT_STATUSES.has(status)) {
      throw new OtlpEndpointError(
        "OTLP_EXPORT_FAILED",
        "OTLP endpoint answered with a redirect",
      );
    }
    return { ok: status >= 200 && status < 300, status };
  };
}

/** Exports an OTLP telemetry payload over HTTP POST with strict endpoint validation, DNS guard, and no redirects. */
export async function exportOtlpPayload(
  options: ExportOtlpOptions,
): Promise<{ readonly ok: boolean; readonly status: number }> {
  const signal = AbortSignal.timeout(
    options.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS,
  );
  const endpoint = await resolveCheckedEndpoint(
    options.endpoint,
    options,
    signal,
  );
  const fetchFn = options.fetchFn ?? sendToChecked(endpoint);
  const response = await fetchFn(endpoint.url.toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(options.payload),
    signal,
    redirect: "error",
  });
  return Object.freeze({ ok: response.ok, status: response.status });
}
