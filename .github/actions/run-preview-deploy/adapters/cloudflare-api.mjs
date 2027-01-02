const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 30_000;

export const UPLOAD_TIMEOUT_MS = 90_000;

export function accountUrl({ accountId, apiToken, apiBaseUrl = DEFAULT_API_BASE }) {
  if (!apiToken || !accountId) {
    throw new Error("PREVIEW_DEPLOY_TOKEN and PREVIEW_DEPLOY_ACCOUNT_ID are required");
  }
  return `${apiBaseUrl.replace(/\/+$/u, "")}/accounts/${encodeURIComponent(accountId)}`;
}

export async function fetchCloudflareJson({
  url,
  method = "GET",
  token,
  body,
  headers = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  fetchImpl,
}) {
  const res = await fetchImpl(url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let parsed = null;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    parsed = null;
  }
  if (!res.ok || (typeof parsed?.success === "boolean" && !parsed.success)) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0]?.message : "";
    throw new Error(
      `Cloudflare Workers API request failed (HTTP ${res.status})${firstErr ? `: ${firstErr}` : ""}`,
    );
  }
  return parsed?.result;
}
