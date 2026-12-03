/**
 * Optional fail-open OTLP/HTTP JSON exporter triggered only when `OTEL_EXPORTER_OTLP_ENDPOINT`
 * is explicitly configured. Keeps `$0` artifact/JSONL storage as the zero-billing default.
 */

const DEFAULT_TIMEOUT_MS = 3000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const BLOCKED_HOSTS = new Set(["169.254.169.254", "metadata.google.internal"]);

export class OtlpEndpointError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "OtlpEndpointError";
  }
}

/**
 * Validate and normalize an `OTEL_EXPORTER_OTLP_ENDPOINT` URL.
 * Rejects embedded credentials, non-HTTP(S) schemes, cloud metadata IPs, and non-loopback `http:`.
 * @param {string} rawUrl
 * @returns {string}
 */
export function validateOtlpEndpoint(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    throw new OtlpEndpointError("OTLP endpoint must be a non-empty URL");
  }
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch (error) {
    throw new OtlpEndpointError(
      `invalid OTLP endpoint URL: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new OtlpEndpointError(
      "OTLP endpoint URL must not contain embedded credentials",
    );
  }
  const hostname = url.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(hostname)) {
    throw new OtlpEndpointError(
      `OTLP endpoint host is forbidden: ${url.hostname}`,
    );
  }
  if (url.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(hostname)) {
      throw new OtlpEndpointError(
        `insecure http:// OTLP endpoint is only allowed for loopback hosts (got ${url.hostname})`,
      );
    }
  } else if (url.protocol !== "https:") {
    throw new OtlpEndpointError(
      `unsupported OTLP endpoint protocol: ${url.protocol}`,
    );
  }
  const cleanPath = url.pathname.replace(/\/+$/u, "");
  if (cleanPath.endsWith("/v1/traces") || cleanPath.endsWith("/v1/logs")) {
    url.pathname = cleanPath;
  } else {
    url.pathname = `${cleanPath}/v1/traces`;
  }
  return url.toString();
}

/**
 * Fail-open export of an OTLP/JSON span payload when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
 * Never throws on network/HTTP/timeout errors so broken telemetry endpoints never break CI.
 * @param {unknown} payload
 * @param {{
 *   readonly endpoint?: string | undefined;
 *   readonly timeoutMs?: number;
 *   readonly fetchImpl?: typeof fetch;
 * }} [options]
 * @returns {Promise<{
 *   readonly exported: boolean;
 *   readonly skipped: boolean;
 *   readonly endpoint?: string;
 *   readonly status?: number;
 *   readonly reason?: string;
 *   readonly error?: string;
 * }>}
 */
export async function exportOtlpPayload(payload, options = {}) {
  const rawEndpoint =
    options.endpoint !== undefined
      ? options.endpoint
      : process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (typeof rawEndpoint !== "string" || rawEndpoint.trim() === "") {
    return Object.freeze({
      exported: false,
      skipped: true,
      reason: "no-endpoint",
    });
  }
  let targetUrl;
  try {
    targetUrl = validateOtlpEndpoint(rawEndpoint);
  } catch (error) {
    return Object.freeze({
      exported: false,
      skipped: false,
      reason: "invalid-endpoint",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(
    100,
    Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  try {
    const response = await fetchImpl(targetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return Object.freeze({
        exported: false,
        skipped: false,
        endpoint: targetUrl,
        status: response.status,
        reason: "http-error",
        error: `OTLP collector responded with HTTP ${response.status}`,
      });
    }
    return Object.freeze({
      exported: true,
      skipped: false,
      endpoint: targetUrl,
      status: response.status,
    });
  } catch (error) {
    return Object.freeze({
      exported: false,
      skipped: false,
      endpoint: targetUrl,
      reason: "transport-error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
