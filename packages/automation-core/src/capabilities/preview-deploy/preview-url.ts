import { stripBiDiControlChars } from "#shared/presentation/index.ts";

const DNS_LABEL_MAX = 63;

function validatePreviewHostname(
  host: string,
  allowedHostSuffixes: readonly string[],
  minHostnameLabels: number,
): string | null {
  const labels = host.split(".");
  if (labels.length < minHostnameLabels) {
    return `preview URL host "${host}" must contain at least ${minHostnameLabels} DNS labels`;
  }
  if (labels.some((label) => label.length === 0 || label.length > DNS_LABEL_MAX)) {
    return `preview URL host "${host}" has an invalid DNS label length`;
  }
  const matchesSuffix = allowedHostSuffixes.some((suffix) => {
    const normalized = suffix.toLowerCase();
    return normalized.startsWith(".")
      ? host.endsWith(normalized) && host.length > normalized.length
      : host === normalized;
  });
  if (!matchesSuffix) {
    return `preview URL host "${host}" is outside allowed host suffixes (${allowedHostSuffixes.join(", ")})`;
  }
  return null;
}

export function validatePreviewUrl(
  rawUrl: string,
  allowedHostSuffixes: readonly string[],
  minHostnameLabels = 3,
): { readonly ok: boolean; readonly url: string; readonly error: string } {
  const cleaned = stripBiDiControlChars(rawUrl).trim();
  if (cleaned === "" || /[\s<>"']/u.test(cleaned)) {
    return { ok: false, url: "", error: "preview URL must not contain whitespace or HTML chars" };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { ok: false, url: "", error: `preview URL "${cleaned}" is not a valid URL` };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, url: "", error: "preview URL must use https:" };
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    return { ok: false, url: "", error: "preview URL must not contain credentials or custom port" };
  }
  const hostError = validatePreviewHostname(
    parsed.hostname.toLowerCase(),
    allowedHostSuffixes,
    minHostnameLabels,
  );
  if (hostError !== null) {
    return { ok: false, url: "", error: hostError };
  }
  return { ok: true, url: parsed.toString(), error: "" };
}
