import {
  FEEDBACK_ALLOWED_MIME_TYPES,
  type FeedbackIdentity,
  type StoredFeedbackAttachment,
} from "./feedback-contract.ts";

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const TARGET_QUALIFIED_RE = /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/u;
const SAFE_KEY_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const MAX_ATTACHMENT_KEY_SEGMENTS = 8;
const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(FEEDBACK_ALLOWED_MIME_TYPES);

export interface CompiledAllowedTargets {
  readonly globalTargets: ReadonlySet<number>;
  readonly perRepoTargets: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface TargetRepositoryResolution {
  readonly ok: boolean;
  readonly status: number;
  readonly repository: string;
  readonly error: string;
  readonly denied: boolean;
}

export function isValidRepoSlug(value: string): boolean {
  const trimmed = value.trim();
  if (!REPO_SLUG_RE.test(trimmed)) return false;
  const parts = trimmed.split("/");
  return (
    parts.length === 2 &&
    parts[0] !== ".." &&
    parts[1] !== ".." &&
    parts[0] !== "." &&
    parts[1] !== "."
  );
}

export function parseAllowedRepositories(
  rawRepositories: readonly string[],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const entry of rawRepositories) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!isValidRepoSlug(trimmed)) {
      throw new Error(`Invalid repository "${entry}" in allowedRepositories`);
    }
    map.set(trimmed.toLowerCase(), trimmed);
  }
  return map;
}

export function resolveTargetRepository(
  requestedRaw: unknown,
  allowedRepos: ReadonlyMap<string, string>,
): TargetRepositoryResolution {
  if (allowedRepos.size === 0) {
    return {
      ok: false,
      status: 403,
      repository: "",
      error: "No repositories are allowed on this ingress",
      denied: true,
    };
  }
  if (requestedRaw === undefined || requestedRaw === "") {
    if (allowedRepos.size === 1) {
      const onlyRepo = allowedRepos.values().next().value ?? "";
      return { ok: true, status: 200, repository: onlyRepo, error: "", denied: false };
    }
    return {
      ok: false,
      status: 400,
      repository: "",
      error: "repository is required when multiple repositories are allowed",
      denied: false,
    };
  }
  if (typeof requestedRaw !== "string" || !isValidRepoSlug(requestedRaw)) {
    return {
      ok: false,
      status: 400,
      repository: "",
      error: "repository must be a valid owner/repo slug",
      denied: false,
    };
  }
  const canonical = allowedRepos.get(requestedRaw.trim().toLowerCase());
  if (!canonical) {
    return {
      ok: false,
      status: 403,
      repository: "",
      error: "Target repository is not allowed",
      denied: true,
    };
  }
  return { ok: true, status: 200, repository: canonical, error: "", denied: false };
}

function addTargetSpec(
  raw: string,
  globalTargets: Set<number>,
  perRepoMutable: Map<string, Set<number>>,
): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (/^[1-9][0-9]{0,9}$/u.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) globalTargets.add(parsed);
    return;
  }
  const match = TARGET_QUALIFIED_RE.exec(trimmed);
  if (!match) return;
  const repoKey = (match[1] ?? "").toLowerCase();
  const num = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isSafeInteger(num) || num <= 0) return;
  let set = perRepoMutable.get(repoKey);
  if (!set) {
    set = new Set<number>();
    perRepoMutable.set(repoKey, set);
  }
  set.add(num);
}

export function compileAllowedTargets(
  targetNumbers: readonly number[] = [],
  targetSpecs: readonly string[] = [],
): CompiledAllowedTargets {
  const globalTargets = new Set<number>();
  const perRepoMutable = new Map<string, Set<number>>();
  for (const n of targetNumbers) {
    if (Number.isSafeInteger(n) && n > 0) globalTargets.add(n);
  }
  for (const raw of targetSpecs) {
    addTargetSpec(raw, globalTargets, perRepoMutable);
  }
  return { globalTargets, perRepoTargets: perRepoMutable };
}

export function isTargetAllowedForRepoAndIdentity(
  identity: FeedbackIdentity,
  repository: string,
  targetNumber: number | null,
  compiled: CompiledAllowedTargets,
): boolean {
  if (identity.allowedTargetNumber !== undefined) {
    return targetNumber === identity.allowedTargetNumber;
  }
  if (targetNumber === null) return true;
  if (compiled.globalTargets.has(targetNumber)) return true;
  return compiled.perRepoTargets.get(repository.toLowerCase())?.has(targetNumber) ?? false;
}

function hasAsciiControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function decodeSafeAttachmentKey(rawPathTail: string): string | null {
  if (!rawPathTail || rawPathTail.startsWith("/") || rawPathTail.endsWith("/")) return null;
  if (rawPathTail.includes("\\") || hasAsciiControlChar(rawPathTail)) return null;
  const rawSegments = rawPathTail.split("/");
  if (rawSegments.length === 0 || rawSegments.length > MAX_ATTACHMENT_KEY_SEGMENTS) return null;
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      !SAFE_KEY_SEGMENT_RE.test(seg)
    ) {
      return null;
    }
    decodedSegments.push(seg);
  }
  return decodedSegments.join("/");
}

export function normalizeSafeBaseUrl(rawUrl: string | undefined): string | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLoopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      return null;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/u, "");
  } catch {
    return null;
  }
}

export function buildAuthenticatedAttachmentUrl(baseUrl: string, key: string): string {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return `${baseUrl}/v1/attachments/${encodedKey}`;
}

export function stampAttachmentUrls(
  stored: readonly StoredFeedbackAttachment[],
  baseUrl: string | null,
): readonly StoredFeedbackAttachment[] {
  if (!baseUrl) return stored;
  return stored.map((item) =>
    item.url ? item : { ...item, url: buildAuthenticatedAttachmentUrl(baseUrl, item.key) },
  );
}

export function isAllowedAttachmentMime(
  value: unknown,
): value is (typeof FEEDBACK_ALLOWED_MIME_TYPES)[number] {
  return typeof value === "string" && ALLOWED_MIME_SET.has(value);
}

export function isIdentityAuthorizedForRepo(
  identity: FeedbackIdentity,
  canonicalRepoLower: string,
  allowedReposCount: number,
): boolean {
  if (identity.authMethod === "hmac-invite") {
    const tokenRepo = identity.allowedRepo?.trim().toLowerCase() ?? "";
    return Boolean(tokenRepo) && tokenRepo === canonicalRepoLower;
  }
  if (identity.allowedRepositories !== undefined) {
    return identity.allowedRepositories.some((entry) => {
      const norm = entry.trim().toLowerCase();
      return norm === "*" || norm === canonicalRepoLower;
    });
  }
  return allowedReposCount === 1;
}
