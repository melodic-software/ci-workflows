import { isValidAllowedPrefetchHost, MAX_ALLOWED_PREFETCH_HOSTS } from "#shared/kernel/index.ts";
import { stripBiDiControlChars } from "#shared/presentation/index.ts";

export const MAX_CONTEXT_REPOS = 5;
export const MAX_PREFETCH_URLS = 10;

export const ALLOWED_PREFETCH_HOSTS: ReadonlySet<string> = new Set([
  "docs.github.com",
  "github.blog",
  "developers.cloudflare.com",
  "developer.mozilla.org",
  "nodejs.org",
  "www.typescriptlang.org",
  "modelcontextprotocol.io",
  "owasp.org",
  "code.claude.com",
  "docs.anthropic.com",
]);

const ALLOWED_PREFETCH_APPLICATION_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/ld+json",
  "application/rss+xml",
  "application/atom+xml",
]);

const PINNED_RAW_GITHUB_PATH_RE =
  /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9._-]{1,100})\/[0-9a-f]{40}\/.+/u;

const REPO_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/u;

export interface PrefetchUrlValidationOptions {
  readonly allowedRawOwners?: ReadonlySet<string> | readonly string[] | undefined;
  readonly currentRepository?: string | undefined;
}

function resolveAllowedRawOwnerSet(options?: PrefetchUrlValidationOptions): ReadonlySet<string> {
  const owners = new Set<string>();
  const addOwner = (candidate: string | undefined): void => {
    const cleaned = String(candidate ?? "")
      .trim()
      .toLowerCase();
    if (cleaned !== "" && REPO_OWNER_RE.test(cleaned)) {
      owners.add(cleaned);
    }
  };
  if (options?.allowedRawOwners !== undefined) {
    for (const owner of options.allowedRawOwners) {
      addOwner(owner);
    }
  }
  const currentRepo = String(options?.currentRepository ?? "").trim();
  if (currentRepo.includes("/")) {
    addOwner(currentRepo.split("/")[0]);
  }
  return owners;
}

function tokenizeListInput(
  raw: string | readonly string[] | undefined,
  label: string,
): {
  readonly ok: boolean;
  readonly items: readonly unknown[];
  readonly error: string;
} {
  if (raw === undefined || raw === "") return { ok: true, items: [], error: "" };
  if (Array.isArray(raw)) return { ok: true, items: [...raw], error: "" };
  const trimmed = String(raw).trim();
  if (trimmed === "") return { ok: true, items: [], error: "" };
  if (!trimmed.startsWith("[")) {
    return { ok: true, items: trimmed.split(/[\r\n,]+/u), error: "" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed)
      ? { ok: true, items: parsed, error: "" }
      : {
          ok: false,
          items: [],
          error: `${label} JSON must be an array of strings`,
        };
  } catch {
    return { ok: false, items: [], error: `${label} JSON is malformed` };
  }
}

function decodeAllowedHostsInput(raw: string | readonly string[] | undefined): {
  readonly ok: boolean;
  readonly items: readonly unknown[];
  readonly error: string;
} {
  if (raw === undefined || raw === "") return { ok: true, items: [], error: "" };
  if (Array.isArray(raw)) return { ok: true, items: raw, error: "" };
  const trimmed = String(raw).trim();
  if (trimmed === "") return { ok: true, items: [], error: "" };
  if (!trimmed.startsWith("[")) {
    return {
      ok: false,
      items: [],
      error: "allowedPrefetchHosts must be a JSON array of hostnames",
    };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed)
      ? { ok: true, items: parsed, error: "" }
      : {
          ok: false,
          items: [],
          error: "allowedPrefetchHosts JSON must be an array of hostnames",
        };
  } catch {
    return { ok: false, items: [], error: "allowedPrefetchHosts JSON is malformed" };
  }
}

export function parseAllowedPrefetchHosts(raw: string | readonly string[] | undefined): {
  readonly ok: boolean;
  readonly hosts: readonly string[];
  readonly error: string;
} {
  const decoded = decodeAllowedHostsInput(raw);
  if (!decoded.ok) return { ok: false, hosts: [], error: decoded.error };
  if (decoded.items.length > MAX_ALLOWED_PREFETCH_HOSTS) {
    return {
      ok: false,
      hosts: [],
      error: `allowedPrefetchHosts exceeds maximum of ${MAX_ALLOWED_PREFETCH_HOSTS} hosts`,
    };
  }
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const item of decoded.items) {
    if (!isValidAllowedPrefetchHost(item)) {
      return {
        ok: false,
        hosts: [],
        error: `allowedPrefetchHosts entry ${JSON.stringify(item)} is not a valid lowercase public HTTPS hostname`,
      };
    }
    if (seen.has(item)) {
      return {
        ok: false,
        hosts: [],
        error: `allowedPrefetchHosts contains duplicate hostname "${item}"`,
      };
    }
    seen.add(item);
    hosts.push(item);
  }
  return { ok: true, hosts, error: "" };
}

export function isAllowedPrefetchContentType(contentType: string): boolean {
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "") return false;
  if (mediaType.startsWith("text/")) return true;
  return ALLOWED_PREFETCH_APPLICATION_TYPES.has(mediaType);
}

function validateContextRepoItem(
  item: unknown,
  currentOwner: string,
): { readonly ok: boolean; readonly slug: string; readonly error: string } {
  if (typeof item !== "string") {
    return {
      ok: false,
      slug: "",
      error: "context-repos entries must be strings",
    };
  }
  const cleaned = stripBiDiControlChars(item).trim();
  if (cleaned === "") return { ok: true, slug: "", error: "" };
  const [owner = "", repoName = ""] = cleaned.split("/");
  if (!REPO_SLUG_RE.test(cleaned) || cleaned.includes("..") || repoName === ".") {
    return {
      ok: false,
      slug: "",
      error: `context-repos entry "${cleaned}" must be a valid owner/repo slug`,
    };
  }
  if (currentOwner !== "" && owner.toLowerCase() !== currentOwner.toLowerCase()) {
    return {
      ok: false,
      slug: "",
      error: `context-repos entry "${cleaned}" must match current owner "${currentOwner}"`,
    };
  }
  return { ok: true, slug: cleaned, error: "" };
}

export function parseContextRepos(
  raw: string | readonly string[] | undefined,
  currentRepository: string,
): {
  readonly ok: boolean;
  readonly repos: readonly string[];
  readonly error: string;
} {
  const tokenized = tokenizeListInput(raw, "context-repos");
  if (!tokenized.ok) return { ok: false, repos: [], error: tokenized.error };
  const [currentOwner = ""] = currentRepository.split("/");
  const seen = new Set<string>();
  const repos: string[] = [];

  for (const item of tokenized.items) {
    const checked = validateContextRepoItem(item, currentOwner);
    if (!checked.ok) return { ok: false, repos: [], error: checked.error };
    if (checked.slug === "") continue;
    const key = checked.slug.toLowerCase();
    if (key === currentRepository.toLowerCase() || seen.has(key)) continue;
    seen.add(key);
    repos.push(checked.slug);
    if (repos.length > MAX_CONTEXT_REPOS) {
      return {
        ok: false,
        repos: [],
        error: `context-repos exceeds maximum of ${MAX_CONTEXT_REPOS} repositories`,
      };
    }
  }
  return { ok: true, repos, error: "" };
}

function isAllowlistedRawGithubPath(
  pathname: string,
  options?: PrefetchUrlValidationOptions,
): boolean {
  if (pathname.includes("..")) return false;
  const match = PINNED_RAW_GITHUB_PATH_RE.exec(pathname);
  if (!match) return false;
  const [, rawOwner = "", repoSegment = ""] = match;
  if (repoSegment === ".") return false;
  return resolveAllowedRawOwnerSet(options).has(rawOwner.toLowerCase());
}

function isExtraAllowedHost(
  host: string,
  extraAllowedHosts: ReadonlySet<string> | readonly string[] | undefined,
): boolean {
  if (extraAllowedHosts === undefined || !isValidAllowedPrefetchHost(host)) return false;
  return Array.isArray(extraAllowedHosts)
    ? extraAllowedHosts.includes(host)
    : (extraAllowedHosts as ReadonlySet<string>).has(host);
}

export function isAllowlistedPrefetchUrl(
  parsed: URL,
  extraAllowedHosts?: ReadonlySet<string> | readonly string[],
  options?: PrefetchUrlValidationOptions,
): boolean {
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "raw.githubusercontent.com") {
    return isAllowlistedRawGithubPath(parsed.pathname, options);
  }
  return ALLOWED_PREFETCH_HOSTS.has(host) || isExtraAllowedHost(host, extraAllowedHosts);
}

function validateSinglePrefetchUrl(
  rawUrl: string,
  extraAllowedHosts?: ReadonlySet<string> | readonly string[],
  options?: PrefetchUrlValidationOptions,
): {
  readonly ok: boolean;
  readonly normalized: string;
  readonly error: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      normalized: "",
      error: `prefetch-urls entry "${rawUrl}" is not a valid URL`,
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      normalized: "",
      error: `prefetch-urls entry "${rawUrl}" must use https:`,
    };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      normalized: "",
      error: `prefetch-urls entry "${rawUrl}" must not contain embedded credentials`,
    };
  }
  if (parsed.port !== "") {
    return {
      ok: false,
      normalized: "",
      error: `prefetch-urls entry "${rawUrl}" must not specify a non-default port`,
    };
  }
  if (!isAllowlistedPrefetchUrl(parsed, extraAllowedHosts, options)) {
    const host = parsed.hostname.toLowerCase();
    return {
      ok: false,
      normalized: "",
      error: `prefetch-urls target "${host}${parsed.pathname}" is not in the documentation allowlist`,
    };
  }
  return { ok: true, normalized: parsed.toString(), error: "" };
}

export function parsePrefetchUrls(
  raw: string | readonly string[] | undefined,
  extraAllowedHosts?: string | readonly string[] | undefined,
  options?: PrefetchUrlValidationOptions,
): {
  readonly ok: boolean;
  readonly urls: readonly string[];
  readonly error: string;
} {
  const parsedExtraHosts = parseAllowedPrefetchHosts(extraAllowedHosts);
  if (!parsedExtraHosts.ok) return { ok: false, urls: [], error: parsedExtraHosts.error };
  const extraHostSet =
    parsedExtraHosts.hosts.length > 0 ? new Set(parsedExtraHosts.hosts) : undefined;
  const tokenized = tokenizeListInput(raw, "prefetch-urls");
  if (!tokenized.ok) return { ok: false, urls: [], error: tokenized.error };
  const seen = new Set<string>();
  const urls: string[] = [];

  for (const item of tokenized.items) {
    if (typeof item !== "string") {
      return {
        ok: false,
        urls: [],
        error: "prefetch-urls entries must be strings",
      };
    }
    const cleaned = stripBiDiControlChars(item).trim();
    if (cleaned === "") continue;
    const validated = validateSinglePrefetchUrl(cleaned, extraHostSet, options);
    if (!validated.ok) return { ok: false, urls: [], error: validated.error };
    if (seen.has(validated.normalized)) continue;
    seen.add(validated.normalized);
    urls.push(validated.normalized);
    if (urls.length > MAX_PREFETCH_URLS) {
      return {
        ok: false,
        urls: [],
        error: `prefetch-urls exceeds maximum of ${MAX_PREFETCH_URLS} URLs`,
      };
    }
  }
  return { ok: true, urls, error: "" };
}
