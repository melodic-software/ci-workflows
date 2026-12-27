import {
  isAllowedPrefetchContentType,
  isAllowlistedPrefetchUrl,
  MAX_CONTEXT_REPOS,
  MAX_PREFETCH_BYTES,
  parseAllowedPrefetchHosts,
} from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";

const PREFETCH_REQUEST_HEADERS = Object.freeze({
  accept: "text/plain, text/markdown, text/html;q=0.8",
  "user-agent": "melodic-ci-workflows-prefetch",
});

function assertAllowedPrefetchContentType(response, url) {
  const contentType = response?.headers?.get?.("content-type") ?? "";
  if (contentType !== "" && !isAllowedPrefetchContentType(contentType)) {
    throw new Error(`Prefetch URL "${url}" returned disallowed Content-Type "${contentType}"`);
  }
}

function resolveExtraAllowedHostSet(rawHosts) {
  const parsed = parseAllowedPrefetchHosts(rawHosts);
  if (!parsed.ok) {
    throw new Error(`Invalid allowedPrefetchHosts: ${parsed.error}`);
  }
  return parsed.hosts.length > 0 ? new Set(parsed.hosts) : undefined;
}

function normalizeVisibility(visibility) {
  return String(visibility ?? "")
    .trim()
    .toLowerCase();
}

export function isSiblingVisibilityAllowed({
  callerVisibility,
  siblingPrivate,
  siblingVisibility,
}) {
  const caller = normalizeVisibility(callerVisibility);
  const sibling = normalizeVisibility(siblingVisibility);
  const isPublic = typeof siblingPrivate === "boolean" && !siblingPrivate && sibling === "public";
  if (caller === "private") return true;
  if (caller === "internal") return isPublic || sibling === "internal";
  return isPublic;
}

function splitRepo(repository) {
  const [owner = "", repo = ""] = String(repository || "").split("/");
  return { owner, repo };
}

async function readBoundedResponseText(response, maxBytes) {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export async function fetchAllowlistedDocUrl(url, fetchImpl = fetch, options = {}) {
  const extraHosts = resolveExtraAllowedHostSet(options?.allowedPrefetchHosts);
  const rawOwnerOptions = {
    currentRepository: options?.repository,
    allowedRawOwners: options?.allowedRawOwners,
  };
  let initialTarget;
  try {
    initialTarget = new URL(url);
  } catch {
    throw new Error(`Prefetch URL "${url}" is not a valid URL`);
  }
  if (!isAllowlistedPrefetchUrl(initialTarget, extraHosts, rawOwnerOptions)) {
    throw new Error(
      `Prefetch URL "${url}" targets disallowed host "${initialTarget.hostname}${initialTarget.pathname}"`,
    );
  }
  const response = await fetchImpl(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: PREFETCH_REQUEST_HEADERS,
  });
  if (response.status >= 300 && response.status < 400) {
    const location = (response.headers?.get?.("location") ?? "").trim();
    if (!location) {
      throw new Error(`Prefetch URL "${url}" redirected without a Location header`);
    }
    const target = new URL(location, url);
    if (!isAllowlistedPrefetchUrl(target, extraHosts, rawOwnerOptions)) {
      throw new Error(
        `Prefetch URL "${url}" redirected to disallowed target "${target.hostname}${target.pathname}"`,
      );
    }
    const follow = await fetchImpl(target.toString(), {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: PREFETCH_REQUEST_HEADERS,
    });
    if (!follow.ok) throw new Error(`Prefetch URL "${url}" failed (HTTP ${follow.status})`);
    assertAllowedPrefetchContentType(follow, target.toString());
    return readBoundedResponseText(follow, MAX_PREFETCH_BYTES);
  }
  if (!response.ok) throw new Error(`Prefetch URL "${url}" failed (HTTP ${response.status})`);
  assertAllowedPrefetchContentType(response, url);
  return readBoundedResponseText(response, MAX_PREFETCH_BYTES);
}

function parseExplicitRepoIds(raw) {
  if (raw === undefined || raw === null || raw === "") return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/u);
  const ids = [];
  const seen = new Set();
  for (const item of items) {
    const text = String(item).trim();
    if (!text) continue;
    if (!/^[1-9][0-9]*$/u.test(text)) {
      throw new Error(`Invalid context-repo-ids entry "${text}": expected positive integer`);
    }
    const id = Number.parseInt(text, 10);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length > MAX_CONTEXT_REPOS) {
    throw new Error(`context-repo-ids may name at most ${MAX_CONTEXT_REPOS} repositories`);
  }
  return ids;
}

async function fetchSingleContextRepoId({ apiUrl, token, slug, callerVisibility, fetchImpl }) {
  const { owner, repo } = splitRepo(slug);
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const response = await fetchImpl(url, {
    headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to resolve context_repo "${slug}" metadata (HTTP ${response.status}); for private sibling repos pass explicit context-repo-ids in options-json`,
    );
  }
  const data = await response.json();
  if (!Number.isSafeInteger(data?.id) || data.id <= 0) {
    throw new Error(`Resolved context_repo "${slug}" returned no numeric repository id`);
  }
  if (
    !isSiblingVisibilityAllowed({
      callerVisibility,
      siblingPrivate: data?.private,
      siblingVisibility: data?.visibility,
    })
  ) {
    throw new Error(
      `Refusing to stage context_repo "${slug}" (visibility "${String(data?.visibility || "private")}") for caller visibility "${callerVisibility || "unknown"}"`,
    );
  }
  return data.id;
}

export async function resolveContextRepoIds({
  apiUrl,
  token,
  repos,
  explicitIds,
  callerVisibility = "",
  fetchImpl = fetch,
}) {
  if (!repos || repos.length === 0) return [];
  const caller = normalizeVisibility(callerVisibility);
  const parsedExplicit = parseExplicitRepoIds(explicitIds);
  if (parsedExplicit.length > 0) {
    if (parsedExplicit.length !== repos.length) {
      throw new Error(
        `context-repo-ids count (${parsedExplicit.length}) must match context-repos count (${repos.length})`,
      );
    }
    if (caller !== "private" && caller !== "internal") {
      throw new Error(
        "Refusing explicit context-repo-ids on a public or unverified-visibility caller repository to prevent artifact exposure",
      );
    }
    return parsedExplicit;
  }

  const ids = [];
  for (const slug of repos) {
    ids.push(
      await fetchSingleContextRepoId({
        apiUrl,
        token,
        slug,
        callerVisibility: caller,
        fetchImpl,
      }),
    );
  }
  return ids;
}
