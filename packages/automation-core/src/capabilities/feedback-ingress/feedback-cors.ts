import { trimTrailingChar } from "#shared/runtime/index.ts";

const SINGLE_LABEL_WILDCARD_RE =
  /^https:\/\/\*(-[a-z0-9](?:[a-z0-9-]{0,52}[a-z0-9])?)?\.([a-z0-9.-]+)$/u;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SHARED_MULTI_TENANT_SUFFIXES: readonly string[] = Object.freeze([
  "workers.dev",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "github.io",
]);

export interface OriginAllowlist {
  readonly exact: ReadonlySet<string>;
  readonly wildcardSuffixes: readonly string[];
  readonly rejected: readonly string[];
}

function isSharedMultiTenantDomain(domain: string): boolean {
  return SHARED_MULTI_TENANT_SUFFIXES.some(
    (suffix) => domain === suffix || domain.endsWith(`.${suffix}`),
  );
}

function parseWildcardOriginSuffix(trimmed: string): string | null {
  const wildcardMatch = SINGLE_LABEL_WILDCARD_RE.exec(trimmed);
  if (!wildcardMatch) return null;
  const labelSuffix = wildcardMatch[1] ?? "";
  const domain = wildcardMatch[2] ?? "";
  const domainLabels = domain.split(".");
  if (!domainLabels.every((seg) => DNS_LABEL_RE.test(seg))) {
    return null;
  }
  if (isSharedMultiTenantDomain(domain)) {
    const isAccountWorkersSubdomain =
      domain.endsWith(".workers.dev") && domainLabels.length >= 3 && labelSuffix !== "";
    return isAccountWorkersSubdomain ? `${labelSuffix}.${domain}` : null;
  }
  return domainLabels.length >= 2 ? `${labelSuffix}.${domain}` : null;
}

function isSafeExactOrigin(trimmed: string): boolean {
  try {
    const parsed = new URL(trimmed);
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    return (parsed.protocol === "https:" || isLocalHttp) && parsed.origin.toLowerCase() === trimmed;
  } catch {
    return false;
  }
}

export function compileOriginAllowlist(origins: readonly string[]): OriginAllowlist {
  const exact = new Set<string>();
  const wildcardSuffixes: string[] = [];
  const rejected: string[] = [];
  for (const raw of origins) {
    const trimmed = trimTrailingChar(raw.trim().toLowerCase(), "/");
    if (!trimmed) continue;
    if (trimmed === "*") {
      rejected.push(raw.trim());
      continue;
    }
    const wildcard = parseWildcardOriginSuffix(trimmed);
    if (wildcard !== null) {
      wildcardSuffixes.push(wildcard);
    } else if (isSafeExactOrigin(trimmed)) {
      exact.add(trimmed);
    } else {
      rejected.push(raw.trim());
    }
  }
  return { exact, wildcardSuffixes, rejected };
}

export function isOriginAllowed(origin: string, allowlist: OriginAllowlist): boolean {
  const normalized = origin.trim().toLowerCase();
  if (allowlist.exact.has(normalized)) return true;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.origin !== normalized) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return allowlist.wildcardSuffixes.some((suffix) => {
    if (!host.endsWith(suffix) || host.length <= suffix.length) return false;
    const prefix = host.slice(0, host.length - suffix.length);
    return !prefix.includes(".") && DNS_LABEL_RE.test(prefix);
  });
}

export function buildCorsHeaders(
  origin: string | null,
  allowlist: OriginAllowlist,
): Record<string, string> {
  if (!origin || !isOriginAllowed(origin, allowlist)) {
    return {};
  }
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers":
      "Content-Type, Authorization, X-Feedback-Token, Cf-Access-Jwt-Assertion",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}
