import { stripBiDiControlChars } from "#shared/presentation/index.ts";

import {
  ALLOWED_PERSISTENT_EVENTS,
  DEFAULT_PREVIEW_PROVIDER,
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_PUBLIC_PREVIEW_PROJECT,
  isAllowedPersistentEvent,
  isSharedEphemeralPreviewProject,
  PREVIEW_LIFECYCLES,
  type PreviewLifecycle,
  parsePreviewLifecycle,
} from "./preview-providers.ts";

export const PREVIEW_MARKER_PREFIX = "<!-- automation-preview:v1";
export const PREVIEW_RESULT_SCHEMA_VERSION = 1 as const;

const PROVIDER_SLUG_RE = /^[a-z][a-z0-9-]{1,39}$/u;
const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,53}$/u;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;
const RAW_ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,127}$/u;
const DNS_LABEL_MAX = 63;

export type PreviewDeployOutcome = "deployed" | "skipped-unconfigured" | "failed";
export type PreviewRepoVisibility = "public" | "private" | "internal" | "unknown";

export interface PreviewDeployRawInput {
  readonly provider?: string | undefined;
  readonly lifecycle?: string | undefined;
  readonly projectName?: string | undefined;
  readonly buildDir?: string | undefined;
  readonly targetNumber?: string | number | undefined;
  readonly commitSha?: string | undefined;
  readonly previewAlias?: string | undefined;
  readonly repository?: string | undefined;
  readonly repositoryVisibility?: string | undefined;
  readonly eventName?: string | undefined;
}

export interface PreviewDeployPlan {
  readonly provider: string;
  readonly lifecycle: PreviewLifecycle;
  readonly projectName: string;
  readonly buildDir: string;
  readonly targetNumber: number | null;
  readonly commitSha: string;
  readonly previewAlias: string;
  readonly repositoryVisibility: PreviewRepoVisibility;
}

export interface PreviewDeployValidationResult {
  readonly ok: boolean;
  readonly plan: PreviewDeployPlan | null;
  readonly errors: readonly string[];
}

export interface PreviewMarkerPayload {
  readonly provider: string;
  readonly url: string;
  readonly sha: string;
  readonly lifecycle: PreviewLifecycle;
}

export interface PreviewDeploymentRecord {
  readonly schema_version: typeof PREVIEW_RESULT_SCHEMA_VERSION;
  readonly outcome: PreviewDeployOutcome;
  readonly provider: string;
  readonly lifecycle: PreviewLifecycle;
  readonly project_name: string;
  readonly preview_alias: string;
  readonly preview_url: string;
  readonly deployment_id: string;
  readonly commit_sha: string;
  readonly target_number: number | null;
  readonly marker: string;
  readonly reason: string;
}

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function normalizeVisibility(raw: string | undefined): PreviewRepoVisibility {
  const cleaned = stripBiDiControlChars(raw ?? "")
    .trim()
    .toLowerCase();
  if (cleaned === "public") return "public";
  if (cleaned === "private") return "private";
  if (cleaned === "internal") return "internal";
  return "unknown";
}

export function resolveDefaultProjectName(visibility: PreviewRepoVisibility): string {
  return visibility === "public" ? DEFAULT_PUBLIC_PREVIEW_PROJECT : DEFAULT_PRIVATE_PREVIEW_PROJECT;
}

function normalizeRelativeDir(raw: string): { readonly ok: boolean; readonly value: string } {
  const trimmed = stripBiDiControlChars(raw).trim().replaceAll("\\", "/");
  if (
    trimmed === "" ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/u.test(trimmed) ||
    /[\0\r\n]/u.test(trimmed)
  ) {
    return { ok: false, value: "" };
  }
  const cleaned = trimmed.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned === "" || cleaned === ".") {
    return { ok: false, value: "" };
  }
  const segments = cleaned.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")) {
    return { ok: false, value: "" };
  }
  return { ok: true, value: cleaned };
}

function parseOptionalTargetNumber(raw: string | number | undefined): {
  readonly ok: boolean;
  readonly value: number | null;
} {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  const text = String(raw).trim();
  if (text === "") return { ok: true, value: null };
  if (!/^[1-9][0-9]{0,9}$/u.test(text)) return { ok: false, value: null };
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { ok: true, value: parsed }
    : { ok: false, value: null };
}

function normalizeSlugField(raw: string | undefined, fallback = ""): string {
  return stripBiDiControlChars(raw ?? fallback)
    .trim()
    .toLowerCase();
}

function extractRepoSlug(repository: string | undefined): string {
  const raw = stripBiDiControlChars(repository ?? "")
    .trim()
    .toLowerCase();
  const repoPart = raw.includes("/") ? (raw.split("/").pop() ?? "") : raw;
  return repoPart
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function fitDnsAliasWithRepoTag(candidate: string, repoTag: string, maxAliasLen: number): string {
  const cleanBase = candidate
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const letterPrefixed = /^[a-z]/u.test(cleanBase) ? cleanBase : `p-${cleanBase}`;
  const tagSuffix = repoTag ? `-${repoTag}` : "";
  const full = `${letterPrefixed}${tagSuffix}`;
  if (full.length <= maxAliasLen) {
    return full;
  }
  const extraHash = repoTag ? fnv1a32Hex(letterPrefixed).slice(0, 4) : fnv1a32Hex(letterPrefixed);
  const tail = `-${extraHash}${tagSuffix}`;
  const headBudget = Math.max(1, maxAliasLen - tail.length);
  const head = letterPrefixed.slice(0, headBudget).replace(/-+$/gu, "") || "p";
  return `${head}${tail}`;
}

export function resolvePreviewAlias(options: {
  readonly rawAlias?: string | undefined;
  readonly repository?: string | undefined;
  readonly targetNumber: number | null;
  readonly commitSha: string;
  readonly projectName: string;
}): { readonly value: string; readonly error: string | null } {
  const maxAliasLen = DNS_LABEL_MAX - 1 - options.projectName.length;
  if (maxAliasLen < 16) {
    return {
      value: "",
      error: `project-name "${options.projectName}" leaves too few characters for a 63-char DNS preview alias`,
    };
  }
  const normalizedRepo = stripBiDiControlChars(options.repository ?? "")
    .trim()
    .toLowerCase();
  const repoSlug = extractRepoSlug(normalizedRepo);
  const repoTag = normalizedRepo ? fnv1a32Hex(normalizedRepo) : "";
  const cleanedAlias = normalizeSlugField(options.rawAlias);
  if (cleanedAlias !== "" && !RAW_ALIAS_RE.test(cleanedAlias)) {
    return {
      value: cleanedAlias,
      error: `preview-alias "${cleanedAlias}" must match [a-z0-9][a-z0-9-]{0,127}`,
    };
  }
  if (
    cleanedAlias !== "" &&
    /^[a-z][a-z0-9-]*$/u.test(cleanedAlias) &&
    cleanedAlias.length <= maxAliasLen &&
    (repoTag === "" || cleanedAlias.endsWith(`-${repoTag}`))
  ) {
    return { value: cleanedAlias, error: null };
  }
  const suffix =
    cleanedAlias ||
    (options.targetNumber === null ? options.commitSha.slice(0, 7) : `n${options.targetNumber}`);
  const namespaced =
    repoSlug && !suffix.startsWith(`${repoSlug}-`) && suffix !== repoSlug
      ? `${repoSlug}-${suffix}`
      : suffix;
  return { value: fitDnsAliasWithRepoTag(namespaced, repoTag, maxAliasLen), error: null };
}

function validatePersistentTarget(options: {
  readonly rawProject: string;
  readonly rawAlias: string | undefined;
  readonly eventName: string;
}): readonly string[] {
  const errors: string[] = [];
  if (!isAllowedPersistentEvent(options.eventName)) {
    const label = options.eventName === "" ? "(empty)" : options.eventName;
    errors.push(
      `lifecycle "persistent" is not permitted on "${label}" event; allowed events: ${ALLOWED_PERSISTENT_EVENTS.join(", ")}`,
    );
  }
  if (options.rawProject === "") {
    errors.push('lifecycle "persistent" requires an explicit dedicated project-name');
  } else if (!PROJECT_NAME_RE.test(options.rawProject)) {
    errors.push(`project-name "${options.rawProject}" must match [a-z0-9][a-z0-9-]{0,53}`);
  } else if (isSharedEphemeralPreviewProject(options.rawProject)) {
    errors.push(
      `lifecycle "persistent" cannot target shared ephemeral preview pool "${options.rawProject}"`,
    );
  }
  if (normalizeSlugField(options.rawAlias) !== "") {
    errors.push('preview-alias is not supported with lifecycle "persistent"');
  }
  return errors;
}

function resolveProjectAndAliasForLifecycle(options: {
  readonly lifecycle: PreviewLifecycle;
  readonly rawProject: string;
  readonly repositoryVisibility: PreviewRepoVisibility;
  readonly rawAlias: string | undefined;
  readonly repository: string | undefined;
  readonly targetNumber: number | null;
  readonly commitSha: string;
  readonly eventName: string;
}): {
  readonly projectName: string;
  readonly previewAlias: string;
  readonly errors: readonly string[];
} {
  if (options.lifecycle === "persistent") {
    return {
      projectName: options.rawProject,
      previewAlias: "",
      errors: validatePersistentTarget(options),
    };
  }

  const errors: string[] = [];
  const projectName = options.rawProject || resolveDefaultProjectName(options.repositoryVisibility);
  if (!PROJECT_NAME_RE.test(projectName)) {
    errors.push(`project-name "${projectName}" must match [a-z0-9][a-z0-9-]{0,53}`);
  }
  const aliasCheck = resolvePreviewAlias({
    rawAlias: options.rawAlias,
    repository: options.repository,
    targetNumber: options.targetNumber,
    commitSha: options.commitSha,
    projectName: PROJECT_NAME_RE.test(projectName) ? projectName : DEFAULT_PRIVATE_PREVIEW_PROJECT,
  });
  if (aliasCheck.error !== null) {
    errors.push(aliasCheck.error);
  }
  return { projectName, previewAlias: aliasCheck.value, errors };
}

export function validatePreviewInput(input: PreviewDeployRawInput): PreviewDeployValidationResult {
  const errors: string[] = [];
  const provider = normalizeSlugField(input.provider, DEFAULT_PREVIEW_PROVIDER);
  if (!PROVIDER_SLUG_RE.test(provider)) {
    errors.push(`provider "${provider}" must be a lower-case kebab slug`);
  }

  const lifecycleCheck = parsePreviewLifecycle(stripBiDiControlChars(input.lifecycle ?? ""));
  if (!lifecycleCheck.ok) {
    errors.push(
      `lifecycle "${normalizeSlugField(input.lifecycle)}" must be one of: ${PREVIEW_LIFECYCLES.join(", ")}`,
    );
  }

  const repositoryVisibility = normalizeVisibility(input.repositoryVisibility);
  const rawProject = normalizeSlugField(input.projectName);

  const dirCheck = normalizeRelativeDir(input.buildDir ?? "dist");
  if (!dirCheck.ok) {
    errors.push(`build-dir "${input.buildDir ?? ""}" must be a safe relative directory path`);
  }

  const targetCheck = parseOptionalTargetNumber(input.targetNumber);
  if (!targetCheck.ok) {
    errors.push(`target-number "${String(input.targetNumber ?? "")}" must be a positive integer`);
  }

  const commitSha = normalizeSlugField(input.commitSha);
  if (!COMMIT_SHA_RE.test(commitSha)) {
    errors.push("commit-sha must be a 40-character hexadecimal git commit SHA");
  }

  const targetResolution = resolveProjectAndAliasForLifecycle({
    lifecycle: lifecycleCheck.value,
    rawProject,
    repositoryVisibility,
    rawAlias: input.previewAlias,
    repository: input.repository,
    targetNumber: targetCheck.value,
    commitSha: COMMIT_SHA_RE.test(commitSha) ? commitSha : "abcdef0",
    eventName: normalizeSlugField(input.eventName),
  });
  errors.push(...targetResolution.errors);

  if (errors.length > 0) {
    return { ok: false, plan: null, errors };
  }

  return {
    ok: true,
    plan: {
      provider,
      lifecycle: lifecycleCheck.value,
      projectName: targetResolution.projectName,
      buildDir: dirCheck.value,
      targetNumber: targetCheck.value,
      commitSha,
      previewAlias: targetResolution.previewAlias,
      repositoryVisibility,
    },
    errors: [],
  };
}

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
